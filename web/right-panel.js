/* SPDX-License-Identifier: GPL-3.0-or-later */
/* TUI RightPanel parity: Info, Files+Editor, Terminal/Processes, Side Chat, Subagents */
(() => {
  'use strict';

  const PANEL_ID = 'right-panel';
  const RESIZER_ID = 'right-panel-resizer';
  const STORAGE_OPEN = 'blora-rp-open';
  const STORAGE_TAB = 'blora-rp-tab';
  const STORAGE_WIDTH = 'blora-rp-width';

  const state = {
    open: false,
    tab: 'info',
    width: 380,
    agentsFilter: 'all',
  };
  const sessions = new Map();
  let active = null;

  function sessionState() {
    const sid = currentSessionId();
    if (!sessions.has(sid)) sessions.set(sid, {
      sid, files: [], directory: '', fileFilter: '', openDocs: [], activeDocPath: null,
      processes: [], selectedProcId: null, procOutput: '',
      sideSessionId: null, sideMessages: [], sideBusy: false, cursor: 0,
    });
    return sessions.get(sid);
  }

  function qs(id) {
    return document.getElementById(id);
  }

  function currentSessionId() {
    return window.BloraWeb?.currentSessionId?.() || null;
  }

  async function apiJson(url, opts = {}) {
    return window.BloraWeb.api(url, { ...opts, silent: true });
  }

  function setOpen(nextOpen) {
    const panel = qs(PANEL_ID);
    const resizer = qs(RESIZER_ID);
    const toggle = qs('toggle-right-panel');
    if (!panel) return;
    state.open = Boolean(nextOpen);
    panel.hidden = !state.open;
    if (resizer) resizer.hidden = !state.open;
    if (toggle) toggle.setAttribute('aria-expanded', state.open ? 'true' : 'false');
    if (state.open) {
      panel.style.width = `${state.width}px`;
      window.BloraLiquid?.initDropletTracks(panel);
      window.BloraLiquid?.updateLens(panel);
      refreshActiveTab();
    }
    try {
      localStorage.setItem(STORAGE_OPEN, state.open ? '1' : '0');
    } catch {}
  }

  function switchTab(tabName) {
    state.tab = tabName;
    try {
      localStorage.setItem(STORAGE_TAB, tabName);
    } catch {}
    const track = qs('rp-tabs');
    if (track) {
      track.querySelectorAll('.ba-droplet-tab').forEach((btn) => {
        const active = btn.dataset.rpTab === tabName;
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        if (active) window.BloraLiquid?.updateDroplet(track, btn);
      });
    }
    ['info', 'files', 'terminal', 'chat', 'agents'].forEach((name) => {
      const pane = qs(`rp-pane-${name}`);
      if (pane) pane.hidden = name !== tabName;
    });
    if (state.open) refreshActiveTab();
  }

  function refreshActiveTab() {
    active = sessionState();
    if (!state.open) return;
    if (state.tab === 'info') renderInfo();
    else if (state.tab === 'files') loadFiles();
    else if (state.tab === 'terminal') loadProcesses();
    else if (state.tab === 'chat') renderSideChat();
    else if (state.tab === 'agents') loadAgents();
  }

  /* ---------- 1. Info Tab ---------- */
  async function renderInfo() {
    const pane = qs('rp-pane-info');
    if (!pane) return;
    const sid = currentSessionId();
    const titleEl = qs('session-title');
    const pathEl = qs('session-path');
    const usageEl = qs('session-usage');
    const modelBtn = qs('composer-meta-model');
    const permBtn = qs('composer-meta-perm');

    let contextInfo = null;
    if (sid) {
      try {
        contextInfo = await apiJson(`/api/sessions/${encodeURIComponent(sid)}/context`);
      } catch {}
    }

    pane.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'ba-dialog__card';
    card.style.display = 'grid';
    card.style.gap = '10px';

    const h = document.createElement('h3');
    h.style.margin = '0';
    h.style.fontSize = '14px';
    h.textContent = titleEl?.textContent || '当前会话';
    card.append(h);

    const rows = [
      ['会话 ID', sid || '未选择'],
      ['工作区', pathEl?.textContent || '—'],
      ['模型', modelBtn?.textContent?.replace(/^◈\s*/, '') || '—'],
      ['权限', permBtn?.textContent?.replace(/^◎\s*/, '') || '—'],
      ['用量', usageEl?.textContent || (contextInfo?.summary || '—')],
    ];

    const dl = document.createElement('dl');
    dl.style.margin = '0';
    dl.style.display = 'grid';
    dl.style.gap = '6px';
    dl.style.fontSize = '12px';

    rows.forEach(([k, v]) => {
      const row = document.createElement('div');
      row.style.display = 'flex';
      row.style.justifyContent = 'space-between';
      row.style.gap = '8px';
      const dt = document.createElement('dt');
      dt.style.color = 'var(--liq-text-2)';
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.style.margin = '0';
      dd.style.fontFamily = k === '会话 ID' ? 'var(--font-mono)' : 'inherit';
      dd.style.overflow = 'hidden';
      dd.style.textOverflow = 'ellipsis';
      dd.style.whiteSpace = 'nowrap';
      dd.style.maxWidth = '200px';
      dd.title = v;
      dd.textContent = v;
      row.append(dt, dd);
      dl.append(row);
    });
    card.append(dl);

    if (sid) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'blora-button';
      copyBtn.dataset.variant = 'secondary';
      copyBtn.dataset.size = 'sm';
      copyBtn.textContent = '复制会话 ID';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(sid);
          window.BloraToast?.show('已复制会话 ID', 'success');
        } catch {}
      });
      card.append(copyBtn);
    }

    const quick = document.createElement('div');
    quick.style.display = 'flex';
    quick.style.flexWrap = 'wrap';
    quick.style.gap = '6px';
    [
      ['files', '打开文件编辑器'],
      ['terminal', '查看后台进程'],
      ['chat', '打开侧聊'],
      ['agents', '管理子代理'],
    ].forEach(([tab, label]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'blora-button';
      b.dataset.variant = 'ghost';
      b.dataset.size = 'sm';
      b.textContent = label;
      b.addEventListener('click', () => switchTab(tab));
      quick.append(b);
    });

    pane.append(card, quick);
  }

  /* ---------- 2. Files + Editor Tab ---------- */
  async function loadFiles(directory = active.directory) {
    const ctx = active;
    const request = ctx.listRequest = Symbol();
    if (directory !== ctx.directory) ctx.fileFilter = '';
    renderFilesPane();
    if (!ctx.sid) return;
    try {
      const data = await apiJson(`/api/sessions/${encodeURIComponent(ctx.sid)}/workspace/directory?${new URLSearchParams({ path: directory })}`);
      if (request !== ctx.listRequest) return;
      ctx.files = data.entries;
      ctx.directory = directory;
      if (ctx === active) renderFilesPane();
    } catch (err) {
      if (ctx === active) window.BloraWeb.showAlert(err.message);
    }
  }

  async function openDoc(path) {
    const ctx = active;
    if (!ctx.sid) return;
    try {
      if (!ctx.openDocs.some(d => d.path === path)) {
        const query = new URLSearchParams({ session: ctx.sid, path, editable: 'true' });
        const { contents, revision } = await apiJson(`/api/workspace/file?${query}`);
        if (!ctx.openDocs.some(d => d.path === path)) {
          ctx.openDocs.push({ path, revision, content: contents, savedContent: contents, dirty: false });
        }
      }
      ctx.activeDocPath = path;
      if (ctx === active) renderFilesPane();
    } catch (err) {
      if (ctx === active) window.BloraWeb.showAlert(err.message);
    }
  }

  async function saveActiveDoc() {
    const ctx = active;
    const doc = ctx.openDocs.find(d => d.path === ctx.activeDocPath);
    if (!doc?.dirty || doc.saving) return;
    const contents = doc.content;
    doc.saving = true;
    try {
      const saved = await apiJson('/api/workspace/file', {
        method: 'PUT', body: JSON.stringify({ session: ctx.sid, path: doc.path, contents, expected_revision: doc.revision }),
      });
      doc.revision = saved.revision;
      doc.savedContent = contents;
      doc.dirty = doc.content !== contents;
      if (ctx === active) renderFilesPane();
    } catch (err) {
      if (ctx === active) window.BloraWeb.showAlert(`未保存，已保留草稿：${err.message}`);
    } finally {
      doc.saving = false;
    }
  }

  function renderFilesPane() {
    const pane = qs('rp-pane-files');
    if (!pane) return;
    pane.innerHTML = '';

    const searchRow = document.createElement('div');
    searchRow.style.display = 'flex';
    searchRow.style.gap = '6px';
    const filterInput = document.createElement('input');
    filterInput.className = 'blora-input';
    filterInput.placeholder = '筛选工作区文件…';
    filterInput.value = active.fileFilter;
    filterInput.addEventListener('input', () => {
      active.fileFilter = filterInput.value;
      renderFileList(listBox);
    });
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'blora-button';
    refreshBtn.dataset.variant = 'ghost';
    refreshBtn.dataset.size = 'sm';
    refreshBtn.textContent = '刷新';
    refreshBtn.addEventListener('click', () => loadFiles());
    searchRow.append(filterInput, refreshBtn);
    pane.append(searchRow);

    const listBox = document.createElement('div');
    listBox.style.maxHeight = active.activeDocPath ? '140px' : '260px';
    listBox.style.overflowY = 'auto';
    listBox.style.display = 'flex';
    listBox.style.flexDirection = 'column';
    listBox.style.gap = '2px';
    renderFileList(listBox);
    pane.append(listBox);

    if (active.openDocs.length > 0) {
      const tabsBar = document.createElement('div');
      tabsBar.className = 'ba-editor-tabs';
      active.openDocs.forEach((doc) => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = `ba-editor-tab${doc.path === active.activeDocPath ? ' is-active' : ''}`;
        const name = doc.path.split('/').pop() || doc.path;
        tab.textContent = `${doc.dirty ? '• ' : ''}${name}`;
        tab.title = doc.path;
        tab.addEventListener('click', () => {
          active.activeDocPath = doc.path;
          renderFilesPane();
        });
        const close = document.createElement('span');
        close.textContent = '×';
        close.style.opacity = '0.6';
        close.addEventListener('click', (e) => {
          e.stopPropagation();
          if (doc.dirty && !window.confirm('放弃未保存的修改？')) return;
          active.openDocs = active.openDocs.filter((d) => d.path !== doc.path);
          if (active.activeDocPath === doc.path) {
            active.activeDocPath = active.openDocs[0]?.path || null;
          }
          renderFilesPane();
        });
        tab.append(close);
        tabsBar.append(tab);
      });
      pane.append(tabsBar);
    }

    const activeDoc = active.openDocs.find((d) => d.path === active.activeDocPath);
    if (activeDoc) {
      const toolbar = document.createElement('div');
      toolbar.style.display = 'flex';
      toolbar.style.justifyContent = 'space-between';
      toolbar.style.alignItems = 'center';
      toolbar.style.gap = '6px';

      const pathLabel = document.createElement('span');
      pathLabel.style.fontSize = '11px';
      pathLabel.style.fontFamily = 'var(--font-mono)';
      pathLabel.style.color = 'var(--liq-text-2)';
      pathLabel.style.overflow = 'hidden';
      pathLabel.style.textOverflow = 'ellipsis';
      pathLabel.textContent = activeDoc.path;

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'blora-button';
      saveBtn.dataset.variant = activeDoc.dirty ? 'primary' : 'secondary';
      saveBtn.dataset.size = 'sm';
      saveBtn.textContent = activeDoc.dirty ? '保存 (Ctrl+S)' : '已保存';
      saveBtn.addEventListener('click', saveActiveDoc);
      toolbar.append(pathLabel, saveBtn);

      const editor = document.createElement('textarea');
      editor.className = 'ba-editor-textarea';
      editor.value = activeDoc.content;
      editor.spellcheck = false;
      editor.addEventListener('input', () => {
        activeDoc.content = editor.value;
        activeDoc.dirty = activeDoc.content !== activeDoc.savedContent;
        saveBtn.dataset.variant = activeDoc.dirty ? 'primary' : 'secondary';
        saveBtn.textContent = activeDoc.dirty ? '保存 (Ctrl+S)' : '已保存';
      });
      editor.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          saveActiveDoc();
        }
      });
      pane.append(toolbar, editor);
    }
  }

  function renderFileList(container) {
    container.innerHTML = '';
    const q = active.fileFilter.trim().toLowerCase();
    if (active.directory) {
      const back = document.createElement('button');
      back.textContent = `上一级 · ${active.directory}`;
      back.onclick = () => loadFiles(active.directory.split('/').slice(0, -1).join('/'));
      container.append(back);
    }
    const filtered = active.files.filter(f => f.name.toLowerCase().includes(q));
    if (filtered.length === 0) {
      const empty = document.createElement('p');
      empty.style.fontSize = '12px';
      empty.style.color = 'var(--liq-text-3)';
      empty.textContent = '没有匹配的工作区文件';
      container.append(empty);
      return;
    }
    filtered.forEach((f) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'blora-button';
      const path = [active.directory, f.name].filter(Boolean).join('/');
      btn.dataset.variant = path === active.activeDocPath ? 'secondary' : 'ghost';
      btn.dataset.size = 'sm';
      btn.style.justifyContent = 'flex-start';
      btn.style.fontFamily = 'var(--font-mono)';
      btn.style.fontSize = '11.5px';
      btn.textContent = f.directory ? `${f.name}/` : f.name;
      btn.addEventListener('click', () => f.directory ? loadFiles(path) : openDoc(path));
      container.append(btn);
    });
  }

  /* ---------- 3. Terminal / Processes Tab ---------- */
  async function loadProcesses() {
    const ctx = active;
    renderTerminalPane();
    if (!ctx.sid) return;
    const base = `/api/sessions/${encodeURIComponent(ctx.sid)}/processes`;
    const request = ctx.processRequest = Symbol();
    try {
      const { processes } = await apiJson(base);
      if (ctx.processRequest !== request) return;
      ctx.processes = processes;
      if (!processes.some(p => p.id === ctx.selectedProcId)) ctx.selectedProcId = processes[0]?.id;
      const out = ctx.selectedProcId && await apiJson(`${base}/${encodeURIComponent(ctx.selectedProcId)}/output`);
      if (ctx.processRequest !== request) return;
      ctx.procOutput = out?.output || '';
    } catch (err) {
      if (ctx.processRequest === request) ctx.procOutput = err.message;
    }
    if (ctx === active) renderTerminalPane();
  }

  function renderTerminalPane() {
    const pane = qs('rp-pane-terminal');
    if (!pane) return;
    pane.innerHTML = '';

    const bar = document.createElement('div');
    bar.style.display = 'flex';
    bar.style.justifyContent = 'space-between';
    bar.style.alignItems = 'center';
    bar.style.gap = '6px';

    const label = document.createElement('span');
    label.style.fontSize = '12px';
    label.style.color = 'var(--liq-text-2)';
    label.textContent = `后台进程 (${active.processes.length})`;

    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'blora-button';
    refresh.dataset.variant = 'ghost';
    refresh.dataset.size = 'sm';
    refresh.textContent = '刷新输出';
    refresh.addEventListener('click', loadProcesses);
    bar.append(label, refresh);
    pane.append(bar);

    if (active.processes.length > 0) {
      const select = document.createElement('select');
      select.className = 'blora-input';
      active.processes.forEach((p) => {
        const id = p.id || p.process_id;
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = `${p.command || id} (${p.status || 'running'})`;
        opt.selected = id === active.selectedProcId;
        select.append(opt);
      });
      select.addEventListener('change', () => {
        active.selectedProcId = select.value;
        loadProcesses();
      });
      pane.append(select);
    }

    const pre = document.createElement('pre');
    pre.className = 'ba-terminal-surface';
    pre.textContent =
      active.procOutput ||
      '暂无进程输出。\n提示：在主对话中运行命令或工具后，后台进程输出可在这里刷新查看。';
    pane.append(pre);
  }

  /* ---------- 4. Independent Side Chat Tab ---------- */
  async function loadSideHistory(ctx) {
    let more;
    do {
      const page = await apiJson(`/api/sessions/${encodeURIComponent(ctx.sideSessionId)}/events/history?after=${ctx.cursor}&limit=200`);
      for (const ev of page.events) {
        if (ev.sequence <= ctx.cursor) continue;
        const text = ev.payload?.text || '';
        const last = ctx.sideMessages.at(-1);
        if (ev.type === 'user.input') ctx.sideMessages.push({ role: 'user', text });
        if (ev.type === 'assistant.delta' || ev.type === 'assistant.message.completed') {
          if (last?.role !== 'assistant' || last.complete) ctx.sideMessages.push({ role: 'assistant', text: '' });
          const msg = ctx.sideMessages.at(-1);
          msg.complete = ev.type === 'assistant.message.completed';
          msg.text = msg.complete ? text || msg.text : msg.text + text;
        }
        ctx.cursor = ev.sequence;
      }
      more = page.has_more && page.events.length;
    } while (more);
  }

  async function sendSidePrompt(text) {
    const ctx = active;
    if (!ctx.sid || !text.trim() || ctx.sideBusy) return;
    ctx.sideBusy = true;
    renderSideChat();
    try {
      if (!ctx.sideSessionId) {
        const main = window.BloraWeb.getState().session;
        if (main?.id !== ctx.sid || !main.workspace_path) throw new Error('请先选择主会话');
        const created = await apiJson('/api/sessions', {
          method: 'POST', body: JSON.stringify({ title: '侧聊', workspace: main.workspace_path, mode: 'code' }),
        });
        ctx.sideSessionId = created.id;
      }
      const base = `/api/sessions/${encodeURIComponent(ctx.sideSessionId)}/runs`;
      const request = crypto.randomUUID();
      await apiJson(base, { method: 'POST', body: JSON.stringify({ prompt: text, request_id: request }) });
      for (;;) {
        const run = await apiJson(`${base}/${request}`);
        await loadSideHistory(ctx);
        if (run.status !== 'running') {
          if (run.status !== 'succeeded') throw new Error(`侧聊运行状态：${run.status}`);
          break;
        }
        if (active === ctx && state.tab === 'chat') renderSideChat();
        await new Promise(resolve => setTimeout(resolve, 800));
      }
    } catch (err) {
      ctx.sideError = err.message;
    } finally {
      ctx.sideBusy = false;
      if (active === ctx) renderSideChat();
    }
  }

  function renderSideChat() {
    const pane = qs('rp-pane-chat');
    if (!pane) return;
    pane.innerHTML = '';

    const head = document.createElement('div');
    head.style.display = 'flex';
    head.style.justifyContent = 'space-between';
    head.style.alignItems = 'center';
    const title = document.createElement('span');
    title.style.fontSize = '12px';
    title.style.color = 'var(--liq-text-2)';
    title.textContent = active.sideSessionId ? `侧聊 · ${active.sideSessionId.slice(0, 8)}` : '独立侧聊会话';
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'blora-button';
    newBtn.dataset.variant = 'ghost';
    newBtn.dataset.size = 'sm';
    newBtn.disabled = active.sideBusy;
    newBtn.textContent = '新侧聊';
    newBtn.addEventListener('click', () => {
      active.cursor = 0;
      active.sideError = '';
      active.sideSessionId = null;
      active.sideMessages = [];
      renderSideChat();
    });
    head.append(title, newBtn);

    const list = document.createElement('div');
    list.style.flex = '1 1 auto';
    list.style.minHeight = '160px';
    list.style.overflowY = 'auto';
    list.style.display = 'flex';
    list.style.flexDirection = 'column';
    list.style.gap = '8px';

    if (active.sideMessages.length === 0) {
      const empty = document.createElement('p');
      empty.style.fontSize = '12px';
      empty.style.color = 'var(--liq-text-3)';
      empty.textContent = '在这里发起独立侧聊，不打断主对话上下文。';
      list.append(empty);
    } else {
      active.sideMessages.forEach((m) => {
        const bubble = document.createElement('div');
        bubble.style.padding = '8px 10px';
        bubble.style.borderRadius = '14px';
        bubble.style.fontSize = '12.5px';
        bubble.style.whiteSpace = 'pre-wrap';
        bubble.style.background = m.role === 'user' ? 'var(--liq-accent-soft)' : 'var(--sheet-2)';
        bubble.textContent = `${m.role === 'user' ? '你' : 'Blora'}: ${m.text}`;
        list.append(bubble);
      });
    }

    const form = document.createElement('form');
    form.style.display = 'flex';
    form.style.gap = '6px';
    const input = document.createElement('input');
    input.className = 'blora-input';
    input.placeholder = '输入侧聊消息…';
    const send = document.createElement('button');
    send.type = 'submit';
    send.className = 'blora-button';
    send.dataset.variant = 'primary';
    send.dataset.size = 'sm';
    input.disabled = send.disabled = active.sideBusy || !active.sid;
    if (active.sideError) {
      const error = document.createElement('p');
      error.textContent = active.sideError;
      list.append(error);
    }
    send.textContent = '发送';
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = input.value;
      input.value = '';
      active.sideError = '';
      sendSidePrompt(val);
    });
    form.append(input, send);

    pane.append(head, list, form);
    list.scrollTop = list.scrollHeight;
  }

  /* ---------- 5. Subagents Tab ---------- */
  async function loadAgents() {
    const pane = qs('rp-pane-agents');
    if (!pane) return;
    const sid = currentSessionId();
    pane.innerHTML = '';

    const bar = document.createElement('div');
    bar.style.display = 'flex';
    bar.style.justifyContent = 'space-between';
    bar.style.alignItems = 'center';
    const filterBtn = document.createElement('button');
    filterBtn.type = 'button';
    filterBtn.className = 'blora-button';
    filterBtn.dataset.variant = 'ghost';
    filterBtn.dataset.size = 'sm';
    filterBtn.textContent = state.agentsFilter === 'all' ? '显示: 全部' : '显示: 运行中';
    filterBtn.addEventListener('click', () => {
      state.agentsFilter = state.agentsFilter === 'all' ? 'active' : 'all';
      loadAgents();
    });
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'blora-button';
    refreshBtn.dataset.variant = 'ghost';
    refreshBtn.dataset.size = 'sm';
    refreshBtn.textContent = '刷新';
    refreshBtn.addEventListener('click', loadAgents);
    bar.append(filterBtn, refreshBtn);
    pane.append(bar);

    if (!sid) {
      const p = document.createElement('p');
      p.style.fontSize = '12px';
      p.style.color = 'var(--liq-text-3)';
      p.textContent = '请先选择一个会话。';
      pane.append(p);
      return;
    }

    let agents = [];
    try {
      const data = await apiJson(`/api/sessions/${encodeURIComponent(sid)}/agents`);
      agents = Array.isArray(data?.agents) ? data.agents : Array.isArray(data) ? data : [];
    } catch {}

    const visible =
      state.agentsFilter === 'active'
        ? agents.filter((a) => ['running', 'pending', 'queued', 'active'].includes(String(a.status).toLowerCase()))
        : agents;

    if (visible.length === 0) {
      const p = document.createElement('p');
      p.style.fontSize = '12px';
      p.style.color = 'var(--liq-text-3)';
      p.textContent = '当前会话没有子代理。';
      pane.append(p);
      return;
    }

    visible.forEach((a) => {
      const card = document.createElement('div');
      card.className = 'ba-dialog__card';
      card.style.display = 'grid';
      card.style.gap = '6px';

      const top = document.createElement('div');
      top.style.display = 'flex';
      top.style.justifyContent = 'space-between';
      const name = document.createElement('strong');
      name.style.fontSize = '12.5px';
      name.textContent = a.role || a.name || a.id;
      const status = document.createElement('span');
      status.className = 'blora-tag';
      status.textContent = a.status || 'unknown';
      top.append(name, status);
      card.append(top);

      if (a.summary) {
        const sum = document.createElement('p');
        sum.style.margin = '0';
        sum.style.fontSize = '12px';
        sum.style.color = 'var(--liq-text-2)';
        sum.textContent = a.summary;
        card.append(sum);
      }

      const actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.gap = '6px';
      const aid = a.id || a.agent_id;
      if (aid) {
        const unread = document.createElement('small');
        unread.className = 'blora-tag';
        unread.dataset.variant = 'info';
        unread.textContent = '消息…';
        apiJson(`/api/agents/${encodeURIComponent(aid)}/messages?status=delivered&limit=20`)
          .then(result => {
            const count = Array.isArray(result?.messages) ? result.messages.length : 0;
            unread.textContent = count ? `${count} 条未读` : '无未读';
          })
          .catch(() => { unread.textContent = '消息不可用'; });
        top.append(unread);
        const inbox = document.createElement('div');
        inbox.hidden = true;
        inbox.className = 'ba-agent-inbox';
        const refreshInbox = async () => {
          inbox.replaceChildren();
          try {
            const result = await apiJson(`/api/agents/${encodeURIComponent(aid)}/messages?limit=20`);
            const messages = Array.isArray(result?.messages) ? result.messages : [];
            if (!messages.length) {
              const empty = document.createElement('p');
              empty.textContent = '暂无消息';
              inbox.append(empty);
            }
            for (const message of messages) {
              const row = document.createElement('article');
              row.className = 'ba-dialog__card';
              const meta = document.createElement('small');
              meta.textContent = `${message.message_kind || 'text'} · ${message.status}`;
              const body = document.createElement('p');
              body.textContent = message.text || '';
              row.append(meta, body);
              if (message.status === 'delivered') {
                const read = document.createElement('button');
                read.type = 'button';
                read.className = 'blora-button';
                read.dataset.variant = 'ghost';
                read.dataset.size = 'sm';
                read.textContent = '标记已读';
                read.addEventListener('click', async () => {
                  await apiJson(`/api/agents/${encodeURIComponent(aid)}/messages/${message.id}/read`, { method: 'POST', body: '{}' });
                  await refreshInbox();
                });
                row.append(read);
              }
              inbox.append(row);
            }
          } catch (error) {
            const failure = document.createElement('p');
            failure.textContent = `消息读取失败：${error?.message || error}`;
            inbox.append(failure);
          }
        };
        const showInbox = document.createElement('button');
        showInbox.type = 'button';
        showInbox.className = 'blora-button';
        showInbox.dataset.variant = 'ghost';
        showInbox.dataset.size = 'sm';
        showInbox.textContent = '消息';
        showInbox.addEventListener('click', async () => {
          inbox.hidden = !inbox.hidden;
          if (inbox.hidden) return;
          await refreshInbox();
        });
        const send = document.createElement('button');
        send.type = 'button';
        send.className = 'blora-button';
        send.dataset.variant = 'ghost';
        send.dataset.size = 'sm';
        send.textContent = '发消息';
        send.addEventListener('click', async () => {
          const text = window.prompt(`发送消息给 ${a.role || aid}`);
          if (!text?.trim()) return;
          try {
            await apiJson(`/api/agents/${encodeURIComponent(aid)}/messages`, {
              method: 'POST',
              body: JSON.stringify({
                sender_session_id: sid,
                message_id: crypto.randomUUID(),
                message: text.trim(),
                delivery: 'wake',
              }),
            });
            inbox.hidden = false;
            await refreshInbox();
          } catch (error) {
            window.alert(`消息发送失败：${error?.message || error}`);
          }
        });
        actions.append(showInbox, send);
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'blora-button';
        cancelBtn.dataset.variant = 'ghost';
        cancelBtn.dataset.size = 'sm';
        cancelBtn.textContent = '停止';
        cancelBtn.addEventListener('click', async () => {
          await apiJson(`/api/agents/${encodeURIComponent(aid)}/cancel`, { method: 'POST', body: '{}' });
          loadAgents();
        });
        actions.append(cancelBtn);
        card.append(actions, inbox);
      } else {
        card.append(actions);
      }
      pane.append(card);
    });
  }

  /* ---------- Init & Resizer ---------- */
  function init() {
    try {
      const savedWidth = parseInt(localStorage.getItem(STORAGE_WIDTH) || '', 10);
      if (savedWidth >= 280 && savedWidth <= 640) state.width = savedWidth;
      const savedTab = localStorage.getItem(STORAGE_TAB);
      if (savedTab) state.tab = savedTab;
    } catch {}

    qs('toggle-right-panel')?.addEventListener('click', () => setOpen(!state.open));
    qs('close-right-panel')?.addEventListener('click', () => setOpen(false));

    qs('rp-tabs')?.querySelectorAll('.ba-droplet-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.rpTab));
    });

    const resizer = qs(RESIZER_ID);
    const panel = qs(PANEL_ID);
    if (resizer && panel) {
      let dragging = false;
      resizer.addEventListener('pointerdown', (e) => {
        dragging = true;
        resizer.classList.add('is-dragging');
        resizer.setPointerCapture(e.pointerId);
      });
      resizer.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const rect = panel.getBoundingClientRect();
        const next = Math.min(640, Math.max(280, rect.right - e.clientX));
        state.width = Math.round(next);
        panel.style.width = `${state.width}px`;
      });
      resizer.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false;
        resizer.classList.remove('is-dragging');
        try {
          localStorage.setItem(STORAGE_WIDTH, String(state.width));
        } catch {}
      });
    }

    window.addEventListener('beforeunload', event => {
      if ([...sessions.values()].some(ctx => ctx.openDocs.some(doc => doc.dirty))) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
    switchTab(state.tab);
    try {
      if (localStorage.getItem(STORAGE_OPEN) === '1') setOpen(true);
    } catch {}
  }

  window.BloraRightPanel = {
    open: (tab) => {
      if (tab) switchTab(tab);
      setOpen(true);
    },
    close: () => setOpen(false),
    toggle: () => setOpen(!state.open),
    refresh: refreshActiveTab,
    openFile: (path) => {
      switchTab('files');
      setOpen(true);
      openDoc(path);
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
