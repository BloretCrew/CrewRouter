// public/js/blora-groups.js — Blora Agent 群聊（第一期：云端群聊）页面模块
// 独立于 blora-agent.js：左侧群列表，中间共享消息时间线（多人 + Blora 实时回复），
// 群设置 / 成员 / 邀请码通过对话框管理。实时事件走 /api/agent/groups/:id/events (SSE)。
(function () {
  'use strict';

  const t = (key, vars) => (typeof window.t === 'function' ? window.t(key, vars) : key);

  function esc(value) {
    if (window.Dom && typeof window.Dom.escapeHtml === 'function') return window.Dom.escapeHtml(value);
    return String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function renderRich(text) {
    if (window.app && typeof window.app._renderSafeMarkdown === 'function') {
      return window.app._renderSafeMarkdown(String(text || ''));
    }
    return esc(text).replace(/\n/g, '<br>');
  }

  async function csrfHeaders(extra = {}) {
    if (window.app && typeof window.app._csrfHeaders === 'function') {
      try { return await window.app._csrfHeaders(extra); } catch (_) { /* 退回额外头 */ }
    }
    return extra;
  }

  async function api(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = {};
    if (options.body != null) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') Object.assign(headers, await csrfHeaders(headers));
    const response = await fetch(`/api/agent/groups${path}`, {
      credentials: 'same-origin',
      method,
      headers,
      body: options.body != null ? JSON.stringify(options.body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(data.error || t('请求失败')), { status: response.status, code: data.code });
    }
    return data;
  }

  function initialOf(name) {
    const text = String(name || '').trim();
    return text ? [...text][0].toUpperCase() : '?';
  }

  function formatTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    if (sameDay) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return date.toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function newClientMessageId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return `g-${window.crypto.randomUUID()}`;
    return `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  const page = {
    bound: false,
    opened: false,
    groups: [],
    activeId: null,
    detail: null,
    messages: [],
    messageById: new Map(),
    cursor: 0,
    runs: new Map(),          // runId -> { id, status, userId, triggerMessageId, messageId, modelId }
    models: [],
    modelsLoaded: false,
    sse: null,
    _renderQueued: false,
    _readTimer: null,
    _detailTimer: null,
    _reconnectDelay: 1000,
    _reconnectTimer: null,
    _pendingGroupId: null,
    _selectedModelByGroup: new Map(),
    approvals: [],            // 待处理审批：{ agentId, agentName, approvalId, connectorRunId, triggerUserId, capability, summary }
    _tools: new Map(),        // runId -> Map(callId -> { tool, status })
    connectors: [],
    _connectorsLoaded: false,
    user: null,
    isOwner: false,

    // ==================== 生命周期 ====================

    async open(extra) {
      this.user = window.app?.user || null;
      this.bind();
      this.opened = true;
      const raw = typeof extra === 'string' ? extra : '';
      if (raw.startsWith('join/')) {
        await this.loadModels();
        await this.handleJoinLink(raw.slice(5));
        return;
      }
      await Promise.all([this.loadGroups(), this.loadModels()]);
      const wanted = Number(raw) || this.activeId || Number(window.app?._groupExtra) || null;
      const target = wanted && this.groups.some(group => Number(group.id) === Number(wanted))
        ? Number(wanted)
        : (this.groups[0] ? Number(this.groups[0].id) : null);
      if (this.activeId && Number(this.activeId) === Number(target) && this.sse?.groupId === Number(target)) {
        if (window.app) window.app._groupExtra = String(this.activeId);
        window.app?._writeConsoleHash?.('bloraGroups', { groupExtra: String(this.activeId) });
        this.renderAll();
        return;
      }
      if (target) await this.selectGroup(target, { silent: true });
      else this.showNoGroup();
    },

    close() {
      // 页面隐藏时暂停实时连接；再次进入时 open() 会重新连接
      this.disconnectEvents();
      this.opened = false;
    },

    bind() {
      if (this.bound) return;
      this.bound = true;
      const $ = id => document.getElementById(id);

      $('bgNewGroup')?.addEventListener('click', () => this.openNewGroupDialog());
      $('bgJoinForm')?.addEventListener('submit', (event) => {
        event.preventDefault();
        const input = $('bgJoinCode');
        const code = String(input?.value || '').trim();
        if (!code) return;
        this.joinByCode(code).then(() => { if (input) input.value = ''; }).catch(error => this.notice(error.message, true));
      });
      $('bgGroupList')?.addEventListener('click', (event) => {
        const item = event.target.closest('[data-group-id]');
        if (!item) return;
        this.selectGroup(Number(item.dataset.groupId));
      });
      $('bgNewGroupForm')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const input = $('bgNewGroupName');
        const name = String(input?.value || '').trim();
        if (!name) return;
        try {
          const data = await api('/', { method: 'POST', body: { name } });
          input.value = '';
          $('bgNewGroupDialog')?.close?.();
          await this.loadGroups();
          if (data.group?.id) await this.selectGroup(Number(data.group.id));
        } catch (error) { this.notice(error.message, true); }
      });
      $('bgComposer')?.addEventListener('submit', (event) => { event.preventDefault(); this.sendMessage(); });
      $('bgInput')?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          this.sendMessage();
        }
      });
      $('bgInput')?.addEventListener('input', () => this.autoGrowInput());
      $('bgInviteBtn')?.addEventListener('click', () => this.openInviteDialog());
      $('bgSettingsBtn')?.addEventListener('click', () => this.openSettingsDialog());

      $('bgSettingsBody')?.addEventListener('click', (event) => this.onSettingsAction(event));
      $('bgSettingsBody')?.addEventListener('submit', (event) => this.onSettingsSubmit(event));
      $('bgSettingsBody')?.addEventListener('change', (event) => this.onSettingsChange(event));
      $('bgInviteBody')?.addEventListener('click', (event) => this.onInviteAction(event));
      $('bgMessages')?.addEventListener('scroll', () => { /* 滚动仅影响自动贴底 */ });
      if (!this._visibilityBound) {
        this._visibilityBound = true;
        document.addEventListener('visibilitychange', () => {
          if (document.hidden) { this.disconnectEvents(); return; }
          if (this.opened && this.activeId && !this.sse) this.resumeEvents(Number(this.activeId));
        });
      }
    },

    // ==================== 数据加载 ====================

    async loadModels() {
      if (this.modelsLoaded) return;
      try {
        const response = await fetch('/api/user/models', { credentials: 'same-origin' });
        const data = response.ok ? await response.json() : [];
        this.models = (Array.isArray(data) ? data : []).filter(model => model && model.output_kind !== 'image');
      } catch (_) {
        this.models = [];
      }
      this.modelsLoaded = true;
      this.renderModelSelect();
    },

    async loadConnectors() {
      try {
        const response = await fetch('/api/connectors', { credentials: 'same-origin' });
        const data = response.ok ? await response.json() : [];
        this.connectors = Array.isArray(data) ? data : [];
      } catch (_) {
        this.connectors = [];
      }
      this._connectorsLoaded = true;
      return this.connectors;
    },

    async loadGroups() {
      try {
        const groups = await api('/');
        this.groups = Array.isArray(groups) ? groups : [];
      } catch (error) {
        this.notice(error.message, true);
        return;
      }
      this.renderGroupList();
      if (this.activeId) {
        const entry = this.groups.find(group => Number(group.id) === Number(this.activeId));
        if (entry) {
          document.getElementById('bgGroupName').textContent = entry.name;
          this.renderGroupMeta();
        }
      }
    },

    async loadDetail(groupId, { silent = false } = {}) {
      try {
        const detail = await api(`/${Number(groupId)}`);
        if (Number(this.activeId) !== Number(groupId)) return;
        this.detail = detail;
        this.isOwner = detail.group?.role === 'owner';
        this.runs.clear();
        for (const run of detail.runs || []) {
          this.runs.set(Number(run.id), { ...run, status: run.status });
        }
        this.renderHeader();
        this.renderRunStatus();
        if (!silent && this._settingsOpen) this.renderSettingsBody();
      } catch (error) {
        if (error.status === 404) this.leaveActive();
        else if (!silent) this.notice(error.message, true);
      }
    },

    async selectGroup(groupId, { silent = false } = {}) {
      const id = Number(groupId);
      if (!Number.isSafeInteger(id) || id < 1) return;
      if (Number(this.activeId) === id && this.sse?.groupId === id) {
        this.renderAll();
        return;
      }
      this.disconnectEvents();
      clearTimeout(this._readTimer);
      this.activeId = id;
      this.detail = null;
      this.messages = [];
      this.messageById = new Map();
      this.cursor = 0;
      this.runs.clear();
      this.approvals = [];
      this._tools.clear();
      this.isOwner = false;
      if (window.app) window.app._groupExtra = String(id);
      window.app?._writeConsoleHash?.('bloraGroups', { groupExtra: String(id) });

      const entry = this.groups.find(group => Number(group.id) === id);
      const host = document.getElementById('bgMessages');
      if (host) host.innerHTML = '';
      document.getElementById('bgGroupName').textContent = entry?.name || t('群聊');
      this.showChat(true);
      this.renderGroupList();
      this.renderHeader();

      const [detailResult, history] = await Promise.all([
        this.loadDetail(id),
        api(`/${id}/messages?limit=50`).catch(error => ({ error }))
      ]);
      if (Number(this.activeId) !== id) return;
      const messages = Array.isArray(history?.messages) ? history.messages : [];
      for (const message of messages) this.upsertMessage(message, { silent: true });
      this.renderMessages(true);
      this.renderModelSelect();
      this.scheduleRead();
      if (!silent) this.renderAll();
      this.resumeEvents(id);
      this.refreshApprovals();
    },

    leaveActive() {
      this.disconnectEvents();
      this.activeId = null;
      this.detail = null;
      this.messages = [];
      this.messageById = new Map();
      this.cursor = 0;
      this.runs.clear();
      this.approvals = [];
      this._tools.clear();
      if (window.app) window.app._groupExtra = null;
      window.app?._writeConsoleHash?.('bloraGroups');
      document.getElementById('bgMessages').innerHTML = '';
      this.showNoGroup();
      this.loadGroups();
    },

    // ==================== 入群链接 ====================

    async joinByCode(code) {
      const normalized = String(code || '').trim();
      if (!normalized) throw new Error(t('请输入邀请码'));
      let preview = null;
      try {
        preview = await api(`/invites/${encodeURIComponent(normalized)}`);
      } catch (error) {
        throw new Error(error.status === 404 ? t('邀请码无效或已过期') : error.message);
      }
      const ok = await window.Dialog?.confirm?.(
        t('加入群聊'),
        `${esc(t('确认加入群聊'))}「${esc(preview.name)}」？`,
        { confirmText: t('加入') }
      );
      if (!ok) return;
      const joined = await api('/join', { method: 'POST', body: { code: normalized } });
      window.app?._writeConsoleHash?.('bloraGroups', { groupExtra: String(joined.groupId) });
      if (window.app) window.app._groupExtra = String(joined.groupId);
      await this.loadGroups();
      await this.selectGroup(Number(joined.groupId));
    },

    async handleJoinLink(code) {
      try {
        await this.joinByCode(decodeURIComponent(code));
      } catch (error) {
        this.notice(error.message, true);
        await this.loadGroups();
        if (this.groups[0]) await this.selectGroup(Number(this.groups[0].id));
        else this.showNoGroup();
      }
      if (!this.activeId) window.app?._writeConsoleHash?.('bloraGroups');
    },

    // ==================== 实时事件 ====================

    resumeEvents(groupId) {
      this.disconnectEvents();
      const controller = new AbortController();
      this.sse = { controller, groupId: Number(groupId) };
      (async () => {
        try {
          const response = await fetch(`/api/agent/groups/${Number(groupId)}/events?after=${Number(this.cursor || 0)}`, {
            credentials: 'same-origin',
            headers: { Accept: 'text/event-stream' },
            signal: controller.signal
          });
          if (!response.ok || !response.body) throw new Error(t('实时连接失败'));
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let boundary;
            while ((boundary = buffer.indexOf('\n\n')) >= 0) {
              const frame = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              for (const line of frame.split('\n')) {
                if (!line.startsWith('data:')) continue;
                let event;
                try { event = JSON.parse(line.slice(5).trim()); } catch (_) { continue; }
                this.handleEvent(event);
              }
            }
          }
        } catch (error) {
          if (controller.signal.aborted) return;
        }
        if (controller.signal.aborted || this.sse?.controller !== controller) return;
        this.sse = null;
        // 断线重连：先补齐游标之后的消息，再重新订阅
        if (Number(this.activeId) === Number(groupId) && !document.hidden) {
          const delay = this._reconnectDelay;
          this._reconnectDelay = Math.min(10_000, delay * 2);
          clearTimeout(this._reconnectTimer);
          this._reconnectTimer = setTimeout(async () => {
            if (Number(this.activeId) !== Number(groupId) || document.hidden) return;
            try {
              const data = await api(`/${Number(groupId)}/messages?after=${Number(this.cursor || 0)}&limit=100`);
              for (const message of data.messages || []) this.upsertMessage(message, { silent: true });
              this.scheduleRender();
            } catch (_) { /* 下次重连再试 */ }
            if (Number(this.activeId) === Number(groupId) && !document.hidden && !this.sse) this.resumeEvents(Number(groupId));
          }, delay);
        }
      })();
    },

    disconnectEvents() {
      if (this.sse?.controller) {
        try { this.sse.controller.abort(); } catch (_) { /* ignore */ }
      }
      this.sse = null;
      clearTimeout(this._reconnectTimer);
    },

    handleEvent(event) {
      if (!event || !this.activeId) return;
      if (event.groupId != null && Number(event.groupId) !== Number(this.activeId)) return;
      switch (event.kind) {
        case 'ready':
          this._reconnectDelay = 1000;
          this.refreshApprovals();
          return;
        case 'message.snapshot':
          if (event.message) { this.upsertMessage(event.message, { silent: true }); this.scheduleRender(); }
          return;
        case 'message.created': {
          const message = event.message;
          if (!message) return;
          this.upsertMessage(message);
          this.scheduleRender();
          if (Number(message.senderUserId) !== Number(this.user?.id)) this.bumpUnread(this.activeId);
          if (!document.hidden) this.scheduleRead();
          return;
        }
        case 'assistant.started': {
          const run = this.runs.get(Number(event.runId)) || {};
          this.runs.set(Number(event.runId), {
            ...run,
            id: Number(event.runId),
            status: 'running',
            userId: event.userId != null ? Number(event.userId) : run.userId,
            triggerMessageId: event.triggerMessageId != null ? Number(event.triggerMessageId) : run.triggerMessageId,
            messageId: Number(event.messageId),
            modelId: event.modelId || run.modelId,
            agentId: event.agentId != null ? Number(event.agentId) : (run.agentId ?? null),
            agentName: event.agentName || run.agentName || null
          });
          this.upsertMessage({
            id: Number(event.messageId),
            groupId: Number(this.activeId),
            senderType: 'assistant',
            content: '',
            reasoning: '',
            status: 'streaming',
            modelId: event.modelId || null,
            agentId: event.agentId != null ? Number(event.agentId) : null,
            replyToMessageId: event.triggerMessageId != null ? Number(event.triggerMessageId) : null,
            createdAt: new Date().toISOString()
          });
          this.scheduleRender();
          this.renderRunStatus();
          return;
        }
        case 'assistant.delta': {
          const message = this.messageById.get(Number(event.messageId));
          if (!message) return;
          if (event.replace) message.content = event.content || '';
          else message.content = (message.content || '') + (event.content || '');
          message.reasoning = (message.reasoning || '') + (event.reasoning || '');
          if (event.agentId != null) message.agentId = Number(event.agentId);
          this.scheduleRender();
          return;
        }
        case 'assistant.completed': {
          const existing = this.messageById.get(Number(event.messageId));
          const message = existing || {
            id: Number(event.messageId),
            groupId: Number(this.activeId),
            senderType: 'assistant',
            createdAt: new Date().toISOString()
          };
          Object.assign(message, {
            content: event.content || '',
            reasoning: event.reasoning || '',
            status: 'complete',
            error: null,
            modelId: event.modelId || message.modelId || null,
            agentId: event.agentId != null ? Number(event.agentId) : (message.agentId ?? null),
            replyToMessageId: event.triggerMessageId != null ? Number(event.triggerMessageId) : message.replyToMessageId ?? null
          });
          this.upsertMessage(message);
          this.clearRunArtifacts(Number(event.runId));
          this.scheduleRender();
          this.renderRunStatus();
          if (this.approvals.length) this.refreshApprovals();
          if (!document.hidden) this.scheduleRead();
          return;
        }
        case 'assistant.failed': {
          const existing = this.messageById.get(Number(event.messageId));
          const message = existing || {
            id: Number(event.messageId),
            groupId: Number(this.activeId),
            senderType: 'assistant',
            createdAt: new Date().toISOString()
          };
          Object.assign(message, {
            content: event.content || message.content || '',
            reasoning: event.reasoning || message.reasoning || '',
            status: event.status === 'cancelled' ? 'cancelled' : 'failed',
            error: event.error || null,
            agentId: event.agentId != null ? Number(event.agentId) : (message.agentId ?? null),
            replyToMessageId: event.triggerMessageId != null ? Number(event.triggerMessageId) : message.replyToMessageId ?? null
          });
          this.upsertMessage(message);
          this.clearRunArtifacts(Number(event.runId));
          this.scheduleRender();
          this.renderRunStatus();
          if (!document.hidden) this.scheduleRead();
          return;
        }
        case 'run.status': {
          if (event.status === 'cancelled') {
            this.clearRunArtifacts(Number(event.runId));
            this.renderRunStatus();
          }
          return;
        }
        case 'agent.tool': {
          const runId = Number(event.runId);
          let map = this._tools.get(runId);
          if (!map) { map = new Map(); this._tools.set(runId, map); }
          const key = event.callId || event.tool || `tool-${map.size}`;
          const previous = map.get(key) || {};
          map.set(key, {
            tool: event.tool || previous.tool || 'tool',
            status: event.status || previous.status || 'running'
          });
          this.renderRunStatus();
          return;
        }
        case 'agent.approval': {
          if (!event.approvalId) return;
          const agent = this.agentById(event.agentId);
          const item = {
            agentId: Number(event.agentId),
            agentName: agent?.displayName || '',
            approvalId: event.approvalId,
            connectorRunId: event.connectorRunId || null,
            runId: event.runId != null ? Number(event.runId) : null,
            triggerUserId: event.triggerUserId != null ? Number(event.triggerUserId) : null,
            capability: event.capability || '',
            summary: event.summary || ''
          };
          this.approvals = this.approvals.filter(entry => entry.approvalId !== item.approvalId).concat(item);
          this.renderRunStatus();
          return;
        }
        case 'agent.approval.resolved': {
          if (!event.approvalId) return;
          this.approvals = this.approvals.filter(entry => entry.approvalId !== event.approvalId);
          this.renderRunStatus();
          return;
        }
        case 'agents.changed': {
          this.scheduleDetailRefresh();
          this.loadGroups();
          return;
        }
        case 'group.updated': {
          this.applyGroupUpdate(event.group);
          return;
        }
        case 'membership.changed': {
          if (event.userId != null && Number(event.userId) === Number(this.user?.id)
            && (event.action === 'removed' || event.action === 'left')) {
            this.leaveActive();
            return;
          }
          this.scheduleDetailRefresh();
          this.loadGroups();
          return;
        }
        case 'group.deleted': {
          this.leaveActive();
          return;
        }
        default:
          return;
      }
    },

    clearRunArtifacts(runId) {
      this.runs.delete(Number(runId));
      this._tools.delete(Number(runId));
      this.approvals = this.approvals.filter(entry => entry.runId == null || Number(entry.runId) !== Number(runId));
    },

    agentById(agentId) {
      if (agentId == null) return null;
      const agents = this.detail?.agents || [];
      return agents.find(agent => Number(agent.id) === Number(agentId)) || null;
    },

    async refreshApprovals() {
      if (!this.activeId) return;
      const gid = Number(this.activeId);
      try {
        const data = await api(`/${gid}/approvals`);
        if (Number(this.activeId) !== gid) return;
        const list = Array.isArray(data.approvals) ? data.approvals : [];
        this.approvals = list;
        this.renderRunStatus();
      } catch (_) { /* 审批列表读取失败不影响时间线 */ }
    },

    canResolveApproval(item) {
      const agent = this.agentById(item.agentId);
      const me = Number(this.user?.id);
      if (agent && Number(agent.ownerUserId) === me) return true;
      const policy = agent?.approvalPolicy || 'owner';
      if (policy === 'any') return true;
      if (policy === 'trigger') return item.triggerUserId != null && Number(item.triggerUserId) === me;
      return false;
    },

    async resolveApproval(approvalId, decision, agentId, connectorRunId) {
      if (!this.activeId) return;
      try {
        await api(`/${Number(this.activeId)}/approvals/${encodeURIComponent(approvalId)}`, {
          method: 'POST',
          body: { decision, agentId: Number(agentId), connectorRunId }
        });
        this.approvals = this.approvals.filter(entry => entry.approvalId !== approvalId);
        this.renderRunStatus();
      } catch (error) {
        this.notice(error.message, true);
        this.refreshApprovals();
      }
    },

    scheduleDetailRefresh() {
      if (this._detailTimer) return;
      this._detailTimer = setTimeout(() => {
        this._detailTimer = null;
        if (this.activeId) this.loadDetail(this.activeId, { silent: true });
      }, 150);
    },

    // ==================== 消息状态 ====================

    isSettled(message) {
      if (!message) return false;
      if (message.senderType === 'assistant' || message.role === 'assistant') {
        return ['complete', 'failed', 'cancelled'].includes(message.status);
      }
      return true;
    },

    upsertMessage(message, { silent = false } = {}) {
      if (!message || message.id == null) return null;
      const id = Number(message.id);
      let existing = this.messageById.get(id);
      if (existing) {
        // 重连快照里的 streaming 消息 content 为空，不能被覆盖回空
        if (message.status === 'streaming' && existing.status === 'streaming' && existing.content && !message.content) {
          return existing;
        }
        Object.assign(existing, message);
      } else {
        existing = { ...message, id };
        this.messages.push(existing);
        this.messages.sort((a, b) => Number(a.id) - Number(b.id));
        this.messageById.set(id, existing);
      }
      if (this.isSettled(existing)) this.cursor = Math.max(Number(this.cursor) || 0, id);
      if (!silent && message.senderType === 'user') this.renderMessages();
      return existing;
    },

    scheduleRender() {
      if (this._renderQueued) return;
      this._renderQueued = true;
      const flush = () => {
        this._renderQueued = false;
        if (this.opened) this.renderMessages();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
      else setTimeout(flush, 16);
    },

    isNearBottom() {
      const host = document.getElementById('bgMessages');
      if (!host) return true;
      return host.scrollHeight - host.scrollTop - host.clientHeight < 90;
    },

    renderMessages(forceScroll = false) {
      const host = document.getElementById('bgMessages');
      if (!host) return;
      const stick = forceScroll || this.isNearBottom();
      const seen = new Set();
      for (const message of this.messages) {
        seen.add(Number(message.id));
        const sig = `${message.status}|${message.error || ''}|${message.senderName || ''}|${message.modelId || ''}|${message.content || ''}|${message.reasoning || ''}`;
        let node = host.querySelector(`:scope > [data-message-id="${Number(message.id)}"]`);
        if (!node) {
          const temp = document.createElement('div');
          temp.innerHTML = this.bubbleHtml(message);
          node = temp.firstElementChild;
          if (node) {
            node._bgSig = sig;
            host.appendChild(node);
          }
        } else if (node._bgSig !== sig) {
          const temp = document.createElement('div');
          temp.innerHTML = this.bubbleHtml(message);
          const fresh = temp.firstElementChild;
          if (fresh) {
            fresh._bgSig = sig;
            node.replaceWith(fresh);
          }
        }
      }
      for (const node of [...host.children]) {
        if (!seen.has(Number(node.dataset.messageId))) node.remove();
      }
      if (stick) host.scrollTop = host.scrollHeight;
    },

    bubbleHtml(message) {
      if (message.senderType === 'assistant') {
        const streaming = message.status === 'streaming';
        const failed = message.status === 'failed';
        const cancelled = message.status === 'cancelled';
        const reasoning = message.reasoning
          ? `<details class="bg-thinking"${streaming ? ' open' : ''}><summary>${esc(t('思考'))}</summary><pre>${esc(message.reasoning)}</pre></details>`
          : '';
        const body = message.content
          ? renderRich(message.content)
          : (streaming ? '<span class="bg-typing" aria-hidden="true">···</span>' : '');
        const agent = message.agentId != null ? this.agentById(message.agentId) : null;
        const modelLabel = agent && agent.kind === 'connector'
          ? `${esc(agent.displayName)} · ${esc(t('连接器 Agent'))}`
          : (message.modelId ? `Blora · ${esc(message.modelId)}` : 'Blora Agent');
        let tag = '';
        if (failed) tag = `<span class="bg-tag bg-tag--error">${esc(message.error || t('回复失败'))}</span>`;
        else if (cancelled) tag = `<span class="bg-tag">${esc(t('已取消'))}</span>`;
        return `<div class="bg-msg bg-msg--agent" data-message-id="${Number(message.id)}">`
          + `<div class="bg-avatar bg-avatar--agent" aria-hidden="true">✦</div>`
          + `<div class="bg-msg__main">`
          + `<div class="bg-msg__meta"><strong>${modelLabel}</strong><time>${esc(formatTime(message.createdAt))}</time>${tag}</div>`
          + `<div class="bg-bubble bg-bubble--agent${streaming ? ' is-streaming' : ''}"><div class="bg-markdown">${body}</div>${reasoning}</div>`
          + '</div></div>';
      }
      const name = message.senderName || t('成员');
      const mine = Number(message.senderUserId) === Number(this.user?.id);
      return `<div class="bg-msg bg-msg--user${mine ? ' is-mine' : ''}" data-message-id="${Number(message.id)}">`
        + `<div class="bg-avatar" aria-hidden="true">${esc(initialOf(name))}</div>`
        + `<div class="bg-msg__main">`
        + `<div class="bg-msg__meta"><strong>${esc(name)}</strong>${mine ? `<span class="bg-you">${esc(t('我'))}</span>` : ''}<time>${esc(formatTime(message.createdAt))}</time></div>`
        + `<div class="bg-bubble bg-bubble--user">${esc(message.content).replace(/\n/g, '<br>')}</div>`
        + '</div></div>';
    },

    scheduleRead() {
      if (this._readTimer) return;
      this._readTimer = setTimeout(() => {
        this._readTimer = null;
        this.markRead();
      }, 800);
    },

    async markRead() {
      if (!this.activeId || document.hidden) return;
      let maxId = 0;
      for (const message of this.messages) {
        if (this.isSettled(message)) maxId = Math.max(maxId, Number(message.id));
      }
      const entry = this.groups.find(group => Number(group.id) === Number(this.activeId));
      const lastRead = Number(this.detail?.group?.lastReadMessageId || entry?.lastReadMessageId || 0);
      if (!maxId || maxId <= lastRead) return;
      try {
        const data = await api(`/${Number(this.activeId)}/read`, { method: 'POST', body: { messageId: maxId } });
        if (this.detail?.group) this.detail.group.lastReadMessageId = Number(data.lastReadMessageId || maxId);
        if (entry) { entry.lastReadMessageId = Number(data.lastReadMessageId || maxId); entry.unreadCount = 0; }
        this.renderGroupList();
      } catch (_) { /* 未读标记失败不影响消息 */ }
    },

    bumpUnread(groupId) {
      const entry = this.groups.find(group => Number(group.id) === Number(groupId));
      if (!entry) return;
      entry.unreadCount = Number(entry.unreadCount || 0) + 1;
      this.renderGroupList();
    },

    // ==================== 发送与取消 ====================

    selectedModelId(groupId) {
      const select = document.getElementById('bgModel');
      const value = select?.value || '';
      if (value) this._selectedModelByGroup.set(Number(groupId), value);
      return value;
    },

    async sendMessage() {
      if (!this.activeId) return;
      const input = document.getElementById('bgInput');
      const content = String(input?.value || '').trim();
      if (!content) return;
      const sendBtn = document.getElementById('bgSend');
      if (this.sending) return;
      this.sending = true;
      if (sendBtn) sendBtn.disabled = true;
      const clientMessageId = newClientMessageId();
      const model = this.selectedModelId(this.activeId);
      try {
        const data = await api(`/${Number(this.activeId)}/messages`, {
          method: 'POST',
          body: { content, clientMessageId, ...(model ? { model } : {}) }
        });
        if (input) { input.value = ''; this.autoGrowInput(); }
        if (data.message) this.upsertMessage(data.message);
        if (data.run) {
          this.runs.set(Number(data.run.id), {
            id: Number(data.run.id),
            status: data.run.status || 'queued',
            userId: Number(data.run.userId),
            triggerMessageId: Number(data.run.triggerMessageId),
            messageId: null,
            modelId: data.run.modelId
          });
          this.renderRunStatus();
        }
        this.renderMessages(true);
      } catch (error) {
        this.notice(error.message, true);
      } finally {
        this.sending = false;
        if (sendBtn) sendBtn.disabled = false;
        input?.focus?.();
      }
    },

    async cancelRun(runId) {
      if (!this.activeId) return;
      try {
        await api(`/${Number(this.activeId)}/runs/${Number(runId)}/cancel`, { method: 'POST' });
        this.renderRunStatus();
      } catch (error) {
        this.notice(error.message, true);
        this.loadDetail(this.activeId, { silent: true });
      }
    },

    autoGrowInput() {
      const input = document.getElementById('bgInput');
      if (!input) return;
      input.style.height = 'auto';
      input.style.height = `${Math.min(200, Math.max(44, input.scrollHeight))}px`;
    },

    // ==================== 渲染：列表 / 头部 / 状态 ====================

    showChat(hasGroup) {
      const chat = document.getElementById('bgMessages');
      const empty = document.getElementById('bgEmpty');
      const composer = document.getElementById('bgComposer');
      const inviteBtn = document.getElementById('bgInviteBtn');
      const settingsBtn = document.getElementById('bgSettingsBtn');
      if (chat) chat.hidden = !hasGroup;
      if (empty) empty.hidden = hasGroup;
      if (composer) composer.hidden = !hasGroup;
      if (inviteBtn) inviteBtn.hidden = !hasGroup;
      if (settingsBtn) settingsBtn.hidden = !hasGroup;
    },

    showNoGroup() {
      this.detail = null;
      this.isOwner = false;
      document.getElementById('bgGroupName').textContent = t('群聊');
      const meta = document.getElementById('bgGroupMeta');
      if (meta) meta.textContent = '';
      this.showChat(false);
      this.renderGroupList();
      const status = document.getElementById('bgRunStatus');
      if (status) { status.hidden = true; status.innerHTML = ''; }
    },

    renderAll() {
      this.renderGroupList();
      this.renderHeader();
      this.renderModelSelect();
      this.renderMessages(true);
      this.renderRunStatus();
    },

    renderGroupList() {
      const host = document.getElementById('bgGroupList');
      if (!host) return;
      if (!this.groups.length) {
        host.innerHTML = `<div class="bg-group-empty">${esc(t('还没有群聊，点击上方按钮新建一个'))}</div>`;
        return;
      }
      host.innerHTML = this.groups.map((group) => {
        const active = Number(group.id) === Number(this.activeId);
        const unread = Number(group.unreadCount || 0);
        const preview = group.lastMessage
          ? (group.lastMessage.senderType === 'assistant' ? `Blora：${group.lastMessage.content || ''}` : (group.lastMessage.content || ''))
          : t('暂无消息');
        return `<button type="button" class="bg-group-item${active ? ' is-active' : ''}" data-group-id="${Number(group.id)}" role="listitem" aria-current="${active ? 'true' : 'false'}">`
          + `<span class="bg-group-item__avatar" aria-hidden="true">${esc(initialOf(group.name))}</span>`
          + '<span class="bg-group-item__body">'
          + `<span class="bg-group-item__top"><strong>${esc(group.name)}</strong>${group.busy ? '<span class="bg-group-item__busy" aria-label="Blora 正在回复">✦</span>' : ''}${unread ? `<span class="bg-badge" aria-label="${esc(t('未读'))}">${unread > 99 ? '99+' : unread}</span>` : ''}</span>`
          + `<span class="bg-group-item__preview">${esc(preview)}</span>`
          + '</span></button>';
      }).join('');
    },

    renderHeader() {
      const group = this.detail?.group;
      const entry = this.groups.find(item => Number(item.id) === Number(this.activeId));
      const name = group?.name || entry?.name || t('群聊');
      const nameEl = document.getElementById('bgGroupName');
      if (nameEl) nameEl.textContent = name;
      const meta = document.getElementById('bgGroupMeta');
      if (meta) {
        const parts = [];
        const members = this.detail?.members;
        if (Array.isArray(members)) parts.push(`${members.length} ${t('位成员')}`);
        const agents = this.detail?.agents;
        if (Array.isArray(agents) && agents.length > 1) parts.push(`${agents.length} ${t('个 Agent')}`);
        const mode = group?.triggerMode || entry?.triggerMode;
        if (mode === 'always') parts.push(t('每条消息都会回复'));
        else parts.push(t('@Blora 触发回复'));
        meta.textContent = parts.join(' · ');
      }
      const inviteBtn = document.getElementById('bgInviteBtn');
      const settingsBtn = document.getElementById('bgSettingsBtn');
      if (inviteBtn) inviteBtn.hidden = !this.activeId;
      if (settingsBtn) settingsBtn.hidden = !this.activeId;
    },

    renderGroupMeta() { this.renderHeader(); },

    renderModelSelect() {
      const select = document.getElementById('bgModel');
      if (!select) return;
      const group = this.detail?.group;
      const entry = this.groups.find(item => Number(item.id) === Number(this.activeId));
      const defaultModel = String(group?.defaultModelId || entry?.defaultModelId || '');
      const remembered = this._selectedModelByGroup.get(Number(this.activeId)) || '';
      const ids = new Set(this.models.map(model => String(model.id)));
      const previous = select.value;
      const options = [`<option value="">${esc(t('默认模型'))}${defaultModel ? `（${esc(defaultModel)}）` : ''}</option>`];
      for (const model of this.models) {
        options.push(`<option value="${esc(model.id)}">${esc(model.name || model.id)}</option>`);
      }
      select.innerHTML = options.join('');
      let chosen = '';
      if (remembered && ids.has(remembered)) chosen = remembered;
      else if (previous && ids.has(previous)) chosen = previous;
      else if (defaultModel && ids.has(defaultModel)) chosen = '';
      select.value = chosen;
      select.disabled = !this.activeId;
      const sendBtn = document.getElementById('bgSend');
      if (sendBtn) sendBtn.disabled = !this.activeId || this.sending;
    },

    renderRunStatus() {
      const host = document.getElementById('bgRunStatus');
      const input = document.getElementById('bgInput');
      if (input) input.disabled = !this.activeId;
      if (!host) return;
      const approvals = this.activeId ? this.approvals : [];
      if (!this.activeId || (!this.runs.size && !approvals.length)) {
        host.hidden = true;
        host.innerHTML = '';
        return;
      }
      const list = [...this.runs.values()].sort((a, b) => Number(a.id) - Number(b.id));
      const running = list.find(run => run.status === 'running');
      const queued = list.filter(run => run.status !== 'running');
      const canCancel = (run) => {
        if (Number(run.userId) === Number(this.user?.id) || this.isOwner) return true;
        const agent = run.agentId != null ? this.agentById(run.agentId) : null;
        return Boolean(agent && Number(agent.ownerUserId) === Number(this.user?.id));
      };
      const parts = [];
      if (running) {
        const agent = running.agentId != null ? this.agentById(running.agentId) : null;
        const who = running.agentName || agent?.displayName || 'Blora';
        const tools = this._tools.get(Number(running.id));
        const activeTool = tools ? [...tools.values()].find(tool => tool.status === 'running') : null;
        parts.push(`<span class="bg-run-chip bg-run-chip--active"><span class="bg-run-spin" aria-hidden="true">✦</span>${esc(who)} ${esc(t('正在回复…'))}`
          + `${activeTool ? `<span class="bg-run-tool">${esc(t('调用工具'))}：${esc(activeTool.tool)}</span>` : ''}`
          + `${canCancel(running) ? `<button type="button" class="bg-run-cancel" data-cancel-run="${Number(running.id)}">${esc(t('停止'))}</button>` : ''}</span>`);
      }
      if (queued.length) {
        parts.push(`<span class="bg-run-chip">${esc(t('排队等待回复'))} · ${queued.length}`);
        if (queued.some(canCancel)) {
          for (const run of queued) {
            if (!canCancel(run)) continue;
            parts.push(`<button type="button" class="bg-run-cancel" data-cancel-run="${Number(run.id)}">${esc(t('取消排队'))}</button>`);
          }
        }
        parts.push('</span>');
      }
      if (approvals.length) {
        for (const item of approvals) {
          const agent = this.agentById(item.agentId);
          const agentName = item.agentName || agent?.displayName || t('Agent');
          const canResolve = this.canResolveApproval(item);
          const connectorRunId = item.connectorRunId || item.runId || '';
          const actions = canResolve && connectorRunId
            ? `<button type="button" class="blora-button" data-approval-decision="allow" data-approval-id="${esc(item.approvalId)}" data-agent-id="${Number(item.agentId)}" data-connector-run="${esc(connectorRunId)}" data-variant="primary" data-size="sm">${esc(t('允许'))}</button>`
              + `<button type="button" class="blora-button" data-approval-decision="deny" data-approval-id="${esc(item.approvalId)}" data-agent-id="${Number(item.agentId)}" data-connector-run="${esc(connectorRunId)}" data-variant="ghost" data-size="sm">${esc(t('拒绝'))}</button>`
            : `<span class="bg-muted">${esc(t('等待 Agent 主人或授权成员处理'))}</span>`;
          parts.push(`<div class="bg-approval" data-approval-id="${esc(item.approvalId)}">`
            + `<div class="bg-approval__head"><span class="bg-avatar bg-avatar--sm bg-avatar--agent" aria-hidden="true">✦</span>`
            + `<strong>${esc(agentName)}</strong>${item.capability ? `<span class="bg-tag">${esc(item.capability)}</span>` : ''}`
            + `<span class="bg-approval__label">${esc(t('请求审批'))}</span></div>`
            + `<div class="bg-approval__summary">${esc(item.summary || t('Agent 请求执行需要确认的操作'))}</div>`
            + `<div class="bg-approval__actions">${actions}</div></div>`);
        }
      }
      host.hidden = false;
      host.innerHTML = parts.join('');
      for (const button of host.querySelectorAll('[data-cancel-run]')) {
        button.addEventListener('click', () => this.cancelRun(Number(button.dataset.cancelRun)));
      }
      for (const button of host.querySelectorAll('[data-approval-decision]')) {
        button.addEventListener('click', () => this.resolveApproval(
          button.dataset.approvalId,
          button.dataset.approvalDecision,
          Number(button.dataset.agentId),
          button.dataset.connectorRun
        ));
      }
    },

    notice(text, isError = false) {
      const host = document.getElementById('bgNotice');
      if (!host) return;
      host.hidden = false;
      host.textContent = text || '';
      host.dataset.tone = isError ? 'error' : 'info';
      clearTimeout(this._noticeTimer);
      this._noticeTimer = setTimeout(() => { host.hidden = true; }, isError ? 5000 : 2500);
    },

    // ==================== 对话框：新建群 / 邀请 / 群设置 ====================

    openNewGroupDialog() {
      const dialog = document.getElementById('bgNewGroupDialog');
      const input = document.getElementById('bgNewGroupName');
      if (input) input.value = '';
      dialog?.show?.();
      setTimeout(() => input?.focus?.(), 30);
    },

    openInviteDialog() {
      if (!this.activeId) return;
      this._inviteOpen = true;
      this.renderInviteBody();
      document.getElementById('bgInviteDialog')?.show?.();
      this.loadDetail(this.activeId, { silent: true }).then(() => { if (this._inviteOpen) this.renderInviteBody(); });
    },

    renderInviteBody() {
      const host = document.getElementById('bgInviteBody');
      if (!host) return;
      const detail = this.detail;
      const invites = (detail?.invites || []).filter(invite => !invite.revokedAt && !invite.usedAt && new Date(invite.expiresAt).getTime() > Date.now());
      const myId = Number(this.user?.id);
      const isOwner = this.isOwner;
      const lastCreated = this._lastInvite;
      const createdBlock = lastCreated && !lastCreated.dismissed
        ? `<div class="bg-invite-created"><div class="bg-invite-created__label">${esc(t('新邀请码（仅显示一次）'))}</div><div class="bg-invite-code">${esc(lastCreated.code)}</div>`
          + `<div class="bg-invite-link"><input class="blora-input" readonly value="${esc(lastCreated.link)}" aria-label="${esc(t('邀请链接'))}"><button type="button" class="blora-button" data-bg-action="copy-link" data-variant="outline" data-size="sm">${esc(t('复制链接'))}</button></div>`
          + `<div class="bg-invite-expire">${esc(t('有效期至'))} ${esc(formatTime(lastCreated.expiresAt))}</div></div>`
        : '';
      host.innerHTML = '<p class="bg-dialog-note">' + esc(t('任何成员都可以生成一次性邀请码或直接按用户名拉人；群主可以移除成员。'))
        + '</p>'
        + createdBlock
        + '<div class="bg-invite-form"><label class="bg-field"><span>' + esc(t('有效期'))
        + '</span><select id="bgInviteHours" class="blora-input"><option value="1">1 ' + esc(t('小时')) + '</option><option value="24" selected>24 ' + esc(t('小时')) + '</option><option value="72">3 ' + esc(t('天')) + '</option><option value="168">7 ' + esc(t('天')) + '</option></select></label>'
        + '<button type="button" class="blora-button" data-bg-action="create-invite" data-variant="primary">' + esc(t('生成邀请码')) + '</button></div>'
        + `<div class="bg-invite-list"><div class="bg-section-title">${esc(t('当前有效的邀请码'))}</div>`
        + (invites.length ? invites.map(invite => `<div class="bg-invite-row"><span>${esc(invite.createdByUsername || t('成员'))} · ${esc(t('有效期至'))} ${esc(formatTime(invite.expiresAt))}</span>`
          + `${(isOwner || Number(invite.createdBy) === myId) ? `<button type="button" class="blora-button" data-bg-action="revoke-invite" data-invite-id="${Number(invite.id)}" data-variant="ghost" data-size="sm">${esc(t('撤销'))}</button>` : ''}</div>`).join('')
          : `<div class="bg-muted">${esc(t('暂无有效邀请码'))}</div>`)
        + '</div>';
    },

    async onInviteAction(event) {
      const button = event.target.closest('[data-bg-action]');
      if (!button || !this.activeId) return;
      const action = button.dataset.bgAction;
      if (action === 'create-invite') {
        const hours = Number(document.getElementById('bgInviteHours')?.value || 24);
        button.disabled = true;
        try {
          const data = await api(`/${Number(this.activeId)}/invites`, { method: 'POST', body: { expiresHours: hours } });
          const link = `${location.origin}${location.pathname}#bloraGroups/join/${encodeURIComponent(data.code)}`;
          this._lastInvite = { code: data.code, link, expiresAt: data.invite?.expiresAt, dismissed: false };
          await this.loadDetail(this.activeId, { silent: true });
          this.renderInviteBody();
        } catch (error) { this.notice(error.message, true); }
        finally { button.disabled = false; }
      } else if (action === 'copy-link') {
        const input = button.closest('.bg-invite-link')?.querySelector('input');
        if (!input) return;
        try {
          await navigator.clipboard.writeText(input.value);
          this.notice(t('已复制邀请链接'));
        } catch (_) {
          input.select?.();
          this.notice(t('请手动复制邀请链接'));
        }
      } else if (action === 'revoke-invite') {
        const inviteId = Number(button.dataset.inviteId);
        try {
          await api(`/${Number(this.activeId)}/invites/${inviteId}`, { method: 'DELETE' });
          await this.loadDetail(this.activeId, { silent: true });
          this.renderInviteBody();
        } catch (error) { this.notice(error.message, true); }
      }
    },

    openSettingsDialog() {
      if (!this.activeId) return;
      this._settingsOpen = true;
      this.renderSettingsBody();
      document.getElementById('bgSettingsDialog')?.show?.();
      this.loadDetail(this.activeId, { silent: true }).then(() => { if (this._settingsOpen) this.renderSettingsBody(); });
      this.loadConnectors().then(() => { if (this._settingsOpen) this.renderSettingsBody(); });
    },

    renderSettingsBody() {
      const host = document.getElementById('bgSettingsBody');
      if (!host) return;
      const detail = this.detail;
      const group = detail?.group;
      const members = detail?.members || [];
      const isOwner = group?.role === 'owner' || this.isOwner;
      const myId = Number(this.user?.id);
      const defaultModelId = String(group?.defaultModelId || '');
      const modelOptions = [`<option value=""${defaultModelId ? '' : ' selected'}>${esc(t('未设置'))}</option>`]
        .concat(this.models.map(model => `<option value="${esc(model.id)}"${String(model.id) === defaultModelId ? ' selected' : ''}>${esc(model.name || model.id)}</option>`))
        .join('');
      const general = isOwner
        ? `<div class="bg-section"><div class="bg-section-title">${esc(t('群设置'))}</div>`
          + `<form id="bgSettingsForm" class="bg-settings-form">`
          + `<label class="bg-field"><span>${esc(t('群名称'))}</span><input class="blora-input" name="name" maxlength="100" value="${esc(group?.name || '')}"></label>`
          + `<label class="bg-field"><span>${esc(t('回复触发方式'))}</span><select class="blora-input" name="triggerMode">`
          + `<option value="mention"${group?.triggerMode !== 'always' ? ' selected' : ''}>${esc(t('仅 @Blora 时回复'))}</option>`
          + `<option value="always"${group?.triggerMode === 'always' ? ' selected' : ''}>${esc(t('每条消息都回复'))}</option></select></label>`
          + `<label class="bg-field"><span>${esc(t('默认模型（可选模型覆盖）'))}</span><select class="blora-input" name="defaultModelId">${modelOptions}</select></label>`
          + `<label class="bg-field"><span>${esc(t('系统提示词（可选）'))}</span><textarea class="blora-textarea" name="systemPrompt" rows="3" maxlength="4000">${esc(group?.systemPrompt || '')}</textarea></label>`
          + `<div class="bg-settings-actions"><button type="submit" class="blora-button" data-variant="primary">${esc(t('保存设置'))}</button></div>`
          + '</form></div>'
        : '';
      const memberRows = members.map((member) => {
        const isOwnerRow = member.role === 'owner';
        const self = Number(member.userId) === myId;
        let actions = '';
        if (isOwner && !self && !isOwnerRow) {
          actions += `<button type="button" class="blora-button" data-bg-action="transfer-owner" data-member-id="${Number(member.userId)}" data-variant="ghost" data-size="sm">${esc(t('转让群主'))}</button>`;
          actions += `<button type="button" class="blora-button" data-bg-action="remove-member" data-member-id="${Number(member.userId)}" data-variant="ghost" data-size="sm">${esc(t('移除'))}</button>`;
        }
        return `<div class="bg-member-row"><span class="bg-avatar bg-avatar--sm" aria-hidden="true">${esc(initialOf(member.name || member.username))}</span>`
          + `<span class="bg-member-name"><strong>${esc(member.name || member.username)}</strong><small>@${esc(member.username || '')}</small></span>`
          + `${isOwnerRow ? `<span class="bg-tag">${esc(t('群主'))}</span>` : ''}${self ? `<span class="bg-tag">${esc(t('我'))}</span>` : ''}`
          + `<span class="bg-member-actions">${actions}</span></div>`;
      }).join('');
      const membersBlock = '<div class="bg-section"><div class="bg-section-title">' + esc(t('成员')) + `（${members.length}）</div>`
        + `<form id="bgAddMemberForm" class="bg-inline-form"><input class="blora-input" name="username" placeholder="${esc(t('输入用户名拉人入群'))}" autocomplete="off"><button type="submit" class="blora-button" data-variant="secondary" data-size="sm">${esc(t('添加'))}</button></form>`
        + '<div class="bg-member-list">' + (memberRows || `<div class="bg-muted">${esc(t('暂无成员'))}</div>`) + '</div></div>';
      const agents = detail?.agents || [];
      const policyText = policy => (policy === 'trigger' ? t('仅触发者可审批')
        : policy === 'any' ? t('任意成员可审批') : t('仅 Agent 主人可审批'));
      const agentRows = agents.map((agent) => {
        const isCloud = agent.kind === 'cloud';
        const mine = Number(agent.ownerUserId) === myId;
        const canEditPolicy = !isCloud && mine;
        const canRemove = !isCloud && (mine || isOwner);
        const policyControl = canEditPolicy
          ? `<select class="blora-input bg-agent-policy" data-agent-policy="${Number(agent.id)}" aria-label="${esc(t('审批策略'))}">`
            + ['owner', 'trigger', 'any'].map(value => `<option value="${value}"${agent.approvalPolicy === value ? ' selected' : ''}>${esc(policyText(value))}</option>`).join('')
            + '</select>'
          : `<span class="bg-tag">${esc(policyText(agent.approvalPolicy || 'owner'))}</span>`;
        const removeButton = canRemove
          ? `<button type="button" class="blora-button" data-bg-action="remove-agent" data-agent-id="${Number(agent.id)}" data-variant="ghost" data-size="sm">${esc(t('移除'))}</button>`
          : '';
        return `<div class="bg-agent-row"><span class="bg-avatar bg-avatar--sm bg-avatar--agent" aria-hidden="true">✦</span>`
          + `<span class="bg-agent-main"><strong>${esc(agent.displayName)}</strong><small>@${esc(agent.mentionKey)} · ${esc(agent.ownerName || t('成员'))}${isCloud ? ` · ${esc(t('云端 Agent'))}` : ''}</small></span>`
          + `<span class="bg-agent-state"><span class="bg-online-dot${agent.online ? ' is-online' : ''}" title="${esc(agent.online ? t('在线') : t('离线'))}"></span>${esc(isCloud ? t('内置') : (agent.online ? t('在线') : t('离线')))}</span>`
          + policyControl + removeButton + '</div>';
      }).join('');
      const myOnlineConnectors = (this.connectors || []).filter(connector => connector && connector.status === 'active' && connector.online);
      const connectorOptions = myOnlineConnectors.length
        ? myOnlineConnectors.map(connector => `<option value="${esc(connector.id)}">${esc(connector.name || connector.id)}</option>`).join('')
        : `<option value="">${esc(t('没有在线的连接器'))}</option>`;
      const addAgentForm = '<form id="bgAddAgentForm" class="bg-inline-form bg-add-agent-form">'
        + `<select class="blora-input" name="connectorId" aria-label="${esc(t('连接器'))}"${myOnlineConnectors.length ? '' : ' disabled'}>${connectorOptions}</select>`
        + `<input class="blora-input" name="displayName" maxlength="60" placeholder="${esc(t('Agent 名称（可选）'))}" autocomplete="off">`
        + `<input class="blora-input" name="mentionKey" maxlength="60" placeholder="${esc(t('@ 名称（可选）'))}" autocomplete="off">`
        + `<select class="blora-input" name="approvalPolicy" aria-label="${esc(t('审批策略'))}">${['owner', 'trigger', 'any'].map(value => `<option value="${value}"${value === 'owner' ? ' selected' : ''}>${esc(policyText(value))}</option>`).join('')}</select>`
        + `<button type="submit" class="blora-button" data-variant="secondary" data-size="sm"${myOnlineConnectors.length ? '' : ' disabled'}>${esc(t('添加 Agent'))}</button>`
        + '</form>'
        + (myOnlineConnectors.length ? '' : `<div class="bg-muted">${esc(t('请先在 Blora Agent 中启动在线连接器，再把它加入群聊。'))}</div>`);
      const agentsBlock = '<div class="bg-section"><div class="bg-section-title">' + esc(t('Agent 成员')) + `（${agents.length}）</div>`
        + '<div class="bg-member-list">' + (agentRows || `<div class="bg-muted">${esc(t('暂无 Agent'))}</div>`) + '</div>'
        + addAgentForm + '</div>';
      const danger = '<div class="bg-section bg-section--danger">'
        + (isOwner
          ? `<button type="button" class="blora-button" data-bg-action="delete-group" data-variant="danger">${esc(t('删除群聊'))}</button>`
          : `<button type="button" class="blora-button" data-bg-action="leave-group" data-variant="danger">${esc(t('退出群聊'))}</button>`)
        + '</div>';
      host.innerHTML = general + membersBlock + agentsBlock + danger;
    },

    async onSettingsSubmit(event) {
      const form = event.target;
      if (form.id === 'bgAddMemberForm') {
        event.preventDefault();
        const username = String(form.username?.value || '').trim();
        if (!username) return;
        try {
          await api(`/${Number(this.activeId)}/members`, { method: 'POST', body: { username } });
          form.reset();
          this.notice(t('已添加成员'));
          await this.loadDetail(this.activeId, { silent: true });
          this.renderSettingsBody();
          this.loadGroups();
        } catch (error) { this.notice(error.message, true); }
        return;
      }
      if (form.id === 'bgAddAgentForm') {
        event.preventDefault();
        const connectorId = String(form.connectorId?.value || '');
        if (!connectorId) return;
        const body = { connectorId, approvalPolicy: form.approvalPolicy?.value || 'owner' };
        const displayName = String(form.displayName?.value || '').trim();
        const mentionKey = String(form.mentionKey?.value || '').trim();
        if (displayName) body.displayName = displayName;
        if (mentionKey) body.mentionKey = mentionKey;
        try {
          await api(`/${Number(this.activeId)}/agents`, { method: 'POST', body });
          this.notice(t('已添加 Agent'));
          await this.loadDetail(this.activeId, { silent: true });
          this.loadConnectors();
          this.renderSettingsBody();
        } catch (error) { this.notice(error.message, true); }
        return;
      }
      if (form.id === 'bgSettingsForm') {
        event.preventDefault();
        const body = {
          name: form.name.value.trim(),
          triggerMode: form.triggerMode.value,
          defaultModelId: form.defaultModelId.value,
          systemPrompt: form.systemPrompt.value
        };
        try {
          const data = await api(`/${Number(this.activeId)}`, { method: 'PATCH', body });
          if (data.group) this.applyGroupUpdate(data.group);
          this.notice(t('已保存'));
          this.renderSettingsBody();
        } catch (error) { this.notice(error.message, true); }
      }
    },

    async onSettingsAction(event) {
      const button = event.target.closest('[data-bg-action]');
      if (!button || !this.activeId) return;
      const action = button.dataset.bgAction;
      const memberId = Number(button.dataset.memberId);
      try {
        if (action === 'remove-member') {
          await api(`/${Number(this.activeId)}/members/${memberId}`, { method: 'DELETE' });
          await this.loadDetail(this.activeId, { silent: true });
          this.renderSettingsBody();
        } else if (action === 'transfer-owner') {
          const ok = await window.Dialog?.confirm?.(t('转让群主'), t('转让后你将变为普通成员，无法再修改群设置或移除成员。'), { confirmText: t('确认转让') });
          if (!ok) return;
          await api(`/${Number(this.activeId)}/members/${memberId}/owner`, { method: 'POST' });
          await this.loadDetail(this.activeId, { silent: true });
          this.renderSettingsBody();
        } else if (action === 'remove-agent') {
          const agentId = Number(button.dataset.agentId);
          const ok = await window.Dialog?.confirm?.(t('移除 Agent'), t('移除后该 Agent 将不再出现在群聊中，历史消息仍会保留。'), { danger: true, confirmText: t('移除') });
          if (!ok) return;
          await api(`/${Number(this.activeId)}/agents/${agentId}`, { method: 'DELETE' });
          await this.loadDetail(this.activeId, { silent: true });
          this.renderSettingsBody();
        } else if (action === 'leave-group') {
          const ok = await window.Dialog?.confirm?.(t('退出群聊'), t('退出后将无法再查看该群聊的消息。'), { danger: true, confirmText: t('退出') });
          if (!ok) return;
          await api(`/${Number(this.activeId)}/members/leave`, { method: 'POST' });
          document.getElementById('bgSettingsDialog')?.close?.();
          this.leaveActive();
        } else if (action === 'delete-group') {
          const ok = await window.Dialog?.confirm?.(t('删除群聊'), t('删除后群内所有消息与成员关系都将被清除，且无法恢复。'), { danger: true, confirmText: t('删除') });
          if (!ok) return;
          await api(`/${Number(this.activeId)}`, { method: 'DELETE' });
          document.getElementById('bgSettingsDialog')?.close?.();
          this.leaveActive();
        }
      } catch (error) { this.notice(error.message, true); }
    },

    async onSettingsChange(event) {
      const select = event.target.closest('[data-agent-policy]');
      if (!select || !this.activeId) return;
      const agentId = Number(select.dataset.agentPolicy);
      if (!Number.isSafeInteger(agentId) || agentId < 1) return;
      try {
        await api(`/${Number(this.activeId)}/agents/${agentId}`, {
          method: 'PATCH',
          body: { approvalPolicy: select.value }
        });
        await this.loadDetail(this.activeId, { silent: true });
        this.renderSettingsBody();
        this.notice(t('已保存'));
      } catch (error) {
        this.notice(error.message, true);
        await this.loadDetail(this.activeId, { silent: true });
        this.renderSettingsBody();
      }
    },

    applyGroupUpdate(group) {
      if (!group) return;
      const entryIndex = this.groups.findIndex(item => Number(item.id) === Number(group.id));
      if (entryIndex >= 0) {
        const merged = { ...this.groups[entryIndex], ...group };
        merged.role = group.role || this.groups[entryIndex].role;
        merged.lastReadMessageId = group.lastReadMessageId ?? this.groups[entryIndex].lastReadMessageId;
        merged.unreadCount = this.groups[entryIndex].unreadCount;
        merged.busy = this.groups[entryIndex].busy;
        merged.lastMessage = this.groups[entryIndex].lastMessage;
        this.groups[entryIndex] = merged;
      }
      if (Number(group.id) === Number(this.activeId)) {
        this.detail = this.detail || { group: null, members: [], runs: [], invites: [] };
        const previousRole = this.detail.group?.role;
        this.detail.group = { ...(this.detail.group || {}), ...group, role: group.role || previousRole || group.role };
        this.isOwner = this.detail.group.role === 'owner';
        this.renderHeader();
        this.renderModelSelect();
      }
      this.renderGroupList();
    }
  };

  window.BloraGroupsPage = page;
})();
