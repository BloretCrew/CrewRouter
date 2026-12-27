(function () {
  'use strict';

  const $ = name => document.getElementById(`baRp${name}`);
  const root = document.getElementById('bloraAgentPage');
  const panel = document.getElementById('baRightPanel');
  const toggleButton = document.getElementById('baRightToggle');
  const resizer = document.getElementById('baRightResizer');
  const body = panel.parentElement;
  const panes = { files: $('Files'), terminal: $('Terminal'), chat: $('Chat') };
  const names = { files: '文件', terminal: '终端', chat: '侧聊' };
  const icons = { files: 'folder-16-regular', terminal: 'code-20-regular', chat: 'chat-16-regular' };
  const enc = encodeURIComponent;
  const tabs = new Set();
  const drafts = new Map(); // Unsaved text never leaves this page or crosses session boundaries.
  function read(key) { try { return localStorage.getItem(`blora-rp-${key}`); } catch (_) { return null; } }
  function store(key, value) { try { localStorage.setItem(`blora-rp-${key}`, value); } catch (_) {} }
  let expanded = read('open') === '1' || (read('open') === null && window.innerWidth >= 1248);
  let active = Object.hasOwn(names, read('tab')) ? read('tab') : 'files';
  let width = Math.min(640, Math.max(280, Number(read('width')) || 360));
  let page, connector, session, key, view, file, process, directory = '';
  let starTimer, heartbeat, noticeTimer;

  const mainReserve = 240 + 24 + 88 * 8;
  function layout() {
    // Keep at least 88 monospace columns for the main transcript, or float over it.
    const available = body.clientWidth - mainReserve;
    const drawer = available < 280 || window.innerWidth <= 800;
    body.classList.toggle('ba-rp-drawer', drawer);
    body.classList.toggle('ba-rp-open', !panel.hidden);
    resizer.hidden = panel.hidden || drawer;
    const actual = Math.min(width, Math.max(280, available));
    body.style.setProperty('--ba-right-width', `${actual}px`);
    resizer.setAttribute('aria-valuenow', actual);
    resizer.setAttribute('aria-valuemin', 280);
    resizer.setAttribute('aria-valuemax', Math.max(280, Math.min(640, available)));
  }
  function resize(value) {
    width = Math.max(280, Math.min(640, body.clientWidth - mainReserve, value));
    layout();
    store('width', width);
  }
  resizer.onpointerdown = e => { if (e.button === 0) resizer.setPointerCapture(e.pointerId); };
  resizer.onpointermove = e => {
    if (resizer.hasPointerCapture(e.pointerId)) resize(body.getBoundingClientRect().right - e.clientX);
  };
  resizer.onkeydown = e => {
    if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      resize(panel.offsetWidth + (e.key === 'ArrowLeft' ? 16 : -16));
    }
  };
  if (window.ResizeObserver) new ResizeObserver(layout).observe(body);
  else window.addEventListener('resize', layout);

  function hint(text = '') {
    $('Hint').textContent = text;
    $('Hint').hidden = !text;
  }
  function busy() {
    const loading = !!(view?.pending || view?.requestId);
    const star = $('Star');
    if (!star) return;
    star.hidden = !loading;
    if (typeof page?.mountBloraLoader === 'function') {
      page.mountBloraLoader(star, loading);
    } else if (loading && typeof page?.bloraStar === 'function') {
      star.textContent = page.bloraStar(0);
    }
  }
  function stop() {
    view?.abort.abort();
    clearTimeout(view?.retry);
    clearTimeout(view?.poll);
    view = null;
    busy();
    hint();
  }
  // Every operation belongs to one visible pane. Late responses, even from a
  // fetch implementation that ignores abort, must not mutate the next pane.
  async function task(fn) {
    const v = view;
    if (!v || v.pending) return;
    v.pending = true;
    hint();
    busy();
    try { await fn(v); }
    catch (error) {
      if (view === v) hint(error.message || t('请求失败'));
    } finally {
      if (view === v) { v.pending = false; busy(); chatControls(v); }
    }
  }
  async function api(v, path, data, method = 'POST') {
    const options = { credentials: 'same-origin', signal: v.abort.signal };
    if (data) Object.assign(options, {
      method, body: JSON.stringify(data), headers: await page.csrfHeaders({ 'Content-Type': 'application/json' }),
    });
    const response = await fetch(`/api/connectors${path}`, options);
    const result = await response.json();
    v.abort.signal.throwIfAborted();
    if (!response.ok) {
      if (method === 'PUT' && response.status === 409 && !['connector_offline', 'unsupported_capability'].includes(result.code)) {
        throw new Error(t('文件版本冲突，草稿已保留。请复制修改后重新打开文件。'));
      }
      throw new Error(result.error || t('请求失败'));
    }
    return result;
  }
  const supports = capability => connector?.capabilities?.includes(capability);
  function row(text, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = button.title = text;
    button.onclick = onClick;
    return button;
  }
  function renderTabs() {
    $('Tabs').replaceChildren();
    for (const tab of tabs) {
      const button = row('', () => open(tab));
      const iconEl = document.createElement('span');
      iconEl.setAttribute('data-fluent-icon', icons[tab]);
      iconEl.setAttribute('data-fluent-size', '16');
      iconEl.setAttribute('aria-hidden', 'true');
      const labelEl = document.createElement('span');
      labelEl.textContent = t(names[tab]);
      button.title = labelEl.textContent;
      button.append(iconEl, labelEl);
      button.id = `baRpTab-${tab}`;
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', String(tab === active));
      button.setAttribute('aria-controls', panes[tab].id);
      button.tabIndex = tab === active ? 0 : -1;
      $('Tabs').append(button);
    }
    $('Title').textContent = t({ files: '工作区文件', terminal: '后台进程', chat: '侧边对话' }[active]);
  }
  function refresh() {
    if (panel.hidden) return;
    stop();
    for (const pane of Object.values(panes)) pane.hidden = true;
    $('Refresh').disabled = true;
    const required = { files: 'files.read', terminal: 'processes.read' }[active];
    if (required && !supports(required)) return hint(t('连接器版本过旧，请升级本机 Blora 后重试。'));
    if (!session?.threadId || !session.daemonSessionId) return hint(t('请先打开本机会话或发送首条消息。'));
    if (active === 'chat' && !session.workspaceId) return hint(t('未获取当前会话工作区，请重新打开会话。'));
    $('Refresh').disabled = false;
    panes[active].hidden = false;
    view = { abort: new AbortController(), base: `/threads/${enc(session.threadId)}` };
    if (active === 'files') { editor(); return task(v => list(v, directory)); }
    if (active === 'terminal') {
      $('ShellBar').hidden = !supports('terminal.pty') || !window.BaPty;
      if (!$('ShellBar').hidden) {
        window.BaPty.mount({ page, connector, base: `/api/connectors${view.base}/terminal`, signal: view.abort.signal });
      }
      return task(processes);
    }
    $('Messages').replaceChildren();
    $('RunStatus').textContent = '';
    $('Send').disabled = true;
    $('Stop').hidden = true;
    return task(history);
  }
  function open(tab = active) {
    if (!connector || !Object.hasOwn(names, tab)) return;
    if (!panel.hidden && active === tab && view) return;
    expanded = true;
    active = tab;
    tabs.add(tab);
    store('tab', tab);
    store('open', '1');
    panel.hidden = false;
    toggleButton.setAttribute('aria-expanded', 'true');
    renderTabs();
    layout();
    return refresh();
  }
  function hide() {
    stop();
    panel.hidden = true;
    toggleButton.setAttribute('aria-expanded', 'false');
    layout();
  }
  function close() {
    expanded = false;
    store('open', '0');
    hide();
    toggleButton.focus();
  }
  function toggle() { if (panel.hidden) { open(); panel.focus(); } else close(); }
  function removeTab() {
    if (active === 'files' && !dismiss()) return;
    if (active === 'chat') {
      $('Prompt').value = '';
      $('Messages').replaceChildren();
    }
    tabs.delete(active);
    if (tabs.size) open([...tabs].at(-1));
    else close();
  }
  function sync(owner, online, context, local) {
    page = owner;
    const visible = root.classList.contains('active');
    if (!visible) online = null;
    if (visible && local && !heartbeat) {
      let pending = false;
      heartbeat = setInterval(async () => {
        if (pending || document.hidden) return;
        pending = true;
        try { await page.loadConnectors(true); } finally { pending = false; }
      }, 10000);
    } else if (!visible || !local) { clearInterval(heartbeat); heartbeat = null; }
    const next = online && JSON.stringify([online.id, context?.threadId, context?.daemonSessionId, context?.workspaceId]);
    if (key === next && JSON.stringify(connector?.capabilities) === JSON.stringify(online?.capabilities)) return;
    if (connector && !online && visible) {
      $('Notice').textContent = local ? t('连接器已离线，本机面板已隐藏。') : t('已离开本机模式，本机面板已隐藏。');
      $('Notice').hidden = false;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { $('Notice').hidden = true; }, 5000);
    } else $('Notice').hidden = true;
    if (key && dirty()) drafts.set(key, file);
    hide();
    connector = online;
    session = online && context;
    key = next;
    toggleButton.hidden = !online;
    file = drafts.get(key);
    drafts.delete(key);
    directory = file?.path.split('/').slice(0, -1).join('/') || '';
    process = null;
    for (const name of ['Entries', 'Filename', 'Path', 'Processes', 'Output', 'Status', 'Messages', 'RunStatus']) $(name).replaceChildren();
    $('Contents').value = $('Prompt').value = '';
    $('Kill').hidden = true;
    if (online && expanded && (context || !body.classList.contains('ba-rp-drawer'))) open();
  }
  new MutationObserver(() => page?.syncRightPanel()).observe(root, { attributes: true, attributeFilter: ['class'] });

  // Files: preserve the read revision and the original line endings on save.
  function dirty() { return file && file.text !== file.original; }
  function discard() { return !dirty() || confirm(t('放弃文件未保存的修改？')); }
  function dismiss() {
    if (!discard()) return false;
    file = null;
    editor();
    return true;
  }
  let imagePreview = null;
  function editor() {
    $('Editor').hidden = !file;
    const isImage = Boolean(file?.imageUrl);
    if (!imagePreview) {
      imagePreview = document.createElement('img');
      imagePreview.id = 'baRpImagePreview';
      imagePreview.alt = '';
      imagePreview.hidden = true;
      $('Editor').append(imagePreview);
    }
    imagePreview.hidden = !isImage;
    imagePreview.src = isImage ? file.imageUrl : '';
    if (isImage) imagePreview.onerror = () => hint(t('图片加载失败，请确认连接器在线且版本已升级。'));
    $('Contents').hidden = isImage;
    $('Contents').value = file?.text || '';
    $('Contents').readOnly = !supports('files.write');
    $('Save').hidden = isImage || $('Contents').readOnly;
    editorStatus();
  }
  function editorStatus() {
    $('Filename').textContent = file ? `${dirty() ? '* ' : ''}${file.path}${$('Contents').readOnly ? t('（只读）') : ''}` : '';
    $('Save').disabled = !dirty();
  }
  function fileIconInfo(entry) {
    if (entry.directory) return { icon: 'folder-16-regular', kind: 'folder' };
    const name = String(entry.name || '').toLowerCase();
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
    if (name.startsWith('.env') || ['lock', 'pem', 'key', 'crt', 'cer'].includes(ext) || name.endsWith('-lock.json') || name.endsWith('.lock')) {
      return { icon: 'lock-closed-16-regular', kind: 'lock' };
    }
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif'].includes(ext)) {
      return { icon: 'image-16-regular', kind: 'image' };
    }
    if (['html', 'htm'].includes(ext)) {
      return { icon: 'globe-16-regular', kind: 'web' };
    }
    if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'sh', 'bash', 'zsh', 'css', 'scss', 'less', 'vue', 'svelte'].includes(ext)) {
      return { icon: 'code-20-regular', kind: 'code' };
    }
    if (['json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'config', 'xml'].includes(ext) || name === 'dockerfile' || name.startsWith('.')) {
      return { icon: 'settings-16-regular', kind: 'config' };
    }
    if (['sql', 'db', 'sqlite', 'sqlite3', 'csv', 'tsv'].includes(ext)) {
      return { icon: 'database-20-regular', kind: 'data' };
    }
    if (['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar'].includes(ext)) {
      return { icon: 'archive-20-regular', kind: 'archive' };
    }
    if (['md', 'mdx', 'txt', 'log', 'pdf', 'doc', 'docx', 'rst'].includes(ext)) {
      return { icon: 'document-text-16-regular', kind: 'doc' };
    }
    return { icon: 'document-16-regular', kind: 'file' };
  }
  async function list(v, path) {
    const { entries } = await api(v, `${v.base}/files?path=${enc(path)}`);
    directory = path;
    $('Path').textContent = `/${path}`;
    $('Up').disabled = !path;
    $('Entries').replaceChildren();
    entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      const child = path ? `${path}/${entry.name}` : entry.name;
      const meta = fileIconInfo(entry);
      const button = row('', () => entry.directory ? task(current => list(current, child)) : openFile(child));
      button.className = 'ba-rp-entry';
      button.dataset.kind = meta.kind;
      button.title = entry.name;
      const iconEl = document.createElement('span');
      iconEl.className = 'ba-rp-entry__icon';
      iconEl.setAttribute('data-fluent-icon', meta.icon);
      iconEl.setAttribute('data-fluent-size', '16');
      iconEl.setAttribute('aria-hidden', 'true');
      const nameEl = document.createElement('span');
      nameEl.className = 'ba-rp-entry__name';
      nameEl.textContent = entry.name;
      button.append(iconEl, nameEl);
      if (entry.directory) {
        const chev = document.createElement('span');
        chev.className = 'ba-rp-entry__chev';
        chev.setAttribute('data-fluent-icon', 'chevron-right-16-regular');
        chev.setAttribute('data-fluent-size', '16');
        chev.setAttribute('aria-hidden', 'true');
        button.append(chev);
      }
      $('Entries').append(button);
    }
    if (!entries.length) {
      const empty = document.createElement('p');
      empty.className = 'ba-rp-empty';
      empty.textContent = t('空目录');
      $('Entries').append(empty);
    }
  }
  async function openFile(path) {
    const origin = session;
    if (active !== 'files' || panel.hidden) await open('files');
    if (origin !== session || active !== 'files' || !view || !discard()) return;
    return task(async v => {
      const isRasterImage = /\.(?:png|jpe?g|webp|gif)$/i.test(path);
      if (isRasterImage && supports('files.binary')) {
        file = { path, imageUrl: `/api/connectors${v.base}/files/image?path=${enc(path)}`, text: '', original: '' };
        editor();
        return;
      }
      const before = file?.text;
      const { contents, revision } = await api(v, `${v.base}/files/content?path=${enc(path)}`);
      if (before !== file?.text && !discard()) return;
      const text = contents.replace(/\r\n/g, '\n');
      file = { path, text, original: text, revision, crlf: contents.includes('\r\n') };
      editor();
    });
  }
  $('Contents').oninput = () => { file.text = $('Contents').value; editorStatus(); };
  $('Dismiss').onclick = dismiss;
  $('Up').onclick = () => task(v => list(v, directory.split('/').slice(0, -1).join('/')));
  $('Save').onclick = () => task(async v => {
    if (!dirty() || !supports('files.write')) return;
    const target = file;
    const { path, text, revision: expectedRevision } = target;
    const contents = target.crlf ? text.replace(/\n/g, '\r\n') : text;
    const result = await api(v, `${v.base}/files/content`, { path, contents, expectedRevision }, 'PUT');
    if (file !== target) return;
    if (!result.written || !result.revision) throw new Error(t('保存失败，草稿已保留。'));
    file.original = text;
    file.revision = result.revision;
    editorStatus();
    hint(t('已保存'));
  });

  // Background process viewer only. Never interpret output as HTML or shell input.
  async function output(v, item) {
    const result = await api(v, `${v.base}/processes/${enc(item.id)}/output`);
    process = item;
    $('Output').textContent = result.output;
    $('Status').textContent = `${item.id} · ${result.status}${result.truncated ? t('（输出已截断）') : ''}`;
    $('Kill').hidden = !supports('processes.kill') || result.status !== 'running';
    for (const button of $('Processes').children) button.setAttribute('aria-pressed', String(button.dataset.id === String(item.id)));
  }
  async function processes(v) {
    const { processes: items } = await api(v, `${v.base}/processes`);
    $('Processes').replaceChildren();
    $('Output').textContent = $('Status').textContent = '';
    $('Kill').hidden = true;
    for (const item of items) {
      const button = row(`${item.status} · ${item.command}`, () => task(current => output(current, item)));
      button.dataset.id = item.id;
      $('Processes').append(button);
    }
    if (!items.length) { $('Processes').textContent = t('暂无后台进程'); process = null; return; }
    await output(v, items.find(item => item.id === process?.id) || items[0]);
  }
  $('Kill').onclick = () => task(async v => {
    if (!process || !supports('processes.kill') || !confirm(`${t('终止后台进程？')}\n${process.command}`)) return;
    const { message } = await api(v, `${v.base}/processes/${enc(process.id)}/kill`, {});
    hint(message);
    await processes(v);
  });

  // Side chat owns its cursor, run, stream and reconnect timers. Only the SSE
  // decoder and CSRF plumbing are shared with the main transcript.
  function message(role, text) {
    const empty = $('Messages').querySelector('.ba-rp-empty');
    if (empty) empty.remove();
    const node = document.createElement('div');
    node.dataset.role = role;
    if (role === 'assistant' && typeof page?.renderRich === 'function') {
      const md = document.createElement('div');
      md.className = 'ba-markdown';
      md.innerHTML = page.renderRich(text || '');
      node.append(md);
    } else {
      node.textContent = text;
    }
    $('Messages').append(node);
    $('Messages').scrollTop = $('Messages').scrollHeight;
    return node;
  }
  function setAssistantContent(node, text) {
    if (!node) return;
    if (typeof page?.renderRich === 'function') {
      let md = node.querySelector('.ba-markdown');
      if (!md) {
        md = document.createElement('div');
        md.className = 'ba-markdown';
        md.parentElement = node;
        node.replaceChildren(md);
      }
      md.innerHTML = page.renderRich(text || '');
    } else {
      node.textContent = text || '';
    }
  }
  function chatControls(v) {
    if (active !== 'chat') return;
    $('Send').disabled = !v.ready || v.pending || !!v.requestId;
    $('Stop').hidden = !v.requestId;
    $('Stop').disabled = v.pending;
  }
  function status(v, state) {
    const labels = { failed: '侧聊运行失败', interrupted: '侧聊运行已中断', cancelled: '侧聊运行已取消' };
    if (state !== 'running') {
      v.requestId = null;
      v.echo = null;
      v.answer = null;
      clearTimeout(v.poll);
    }
    if (state !== 'running') $('RunStatus').textContent = labels[state] ? t(labels[state]) : '';
    chatControls(v);
    busy();
  }
  function event(v, frame) {
    if (view !== v || !frame) return;
    const canonical = frame.event || frame;
    const sequence = Number(frame.sequence || canonical.sequence || 0);
    if (frame.kind === 'run.event' || canonical.type) {
      if (sequence && sequence <= v.after) return;
      if (sequence) v.after = sequence;
    }
    if (v.requestId && frame.requestId && frame.requestId !== v.requestId) return;
    if (frame.kind === 'run.status') {
      if (frame.status === 'running') {
        v.requestId = frame.requestId || v.requestId;
        if (v.requestId) monitor(v);
      }
      status(v, frame.status);
      return;
    }
    const type = canonical.type || frame.kind;
    if (type === 'approval.requested') $('RunStatus').textContent = t('等待审批（daemon 侧聊暂不支持审批）');
    if (type === 'approval.resolved') $('RunStatus').textContent = '';
    const text = canonical.payload?.text;
    if (typeof text !== 'string') return;
    if (type === 'user.input') {
      if (text !== v.echo) message('user', text);
      v.echo = v.answer = null;
    } else if (type === 'assistant.delta') {
      v.answer ||= message('assistant', '');
      v.answerText = (v.answerText || '') + text;
      setAssistantContent(v.answer, v.answerText);
      $('Messages').scrollTop = $('Messages').scrollHeight;
    } else if (type === 'assistant.message.completed') {
      if (v.answer) {
        setAssistantContent(v.answer, text);
      } else {
        const last = $('Messages').lastElementChild;
        if (last?.dataset.role === 'assistant' && last.textContent.trim() === text.trim()) {
          setAssistantContent(last, text);
        } else if (text.trim()) {
          message('assistant', text);
        }
      }
      v.answer = null;
      v.answerText = '';
      $('Messages').scrollTop = $('Messages').scrollHeight;
    }
  }
  async function stream(v) {
    const signal = v.abort.signal;
    try {
      const response = await fetch(`/api/connectors${v.side}/events?after=${v.after}`, {
        credentials: 'same-origin', headers: { Accept: 'text/event-stream' }, signal,
      });
      if (!response.ok) throw new Error();
      if (view !== v) return;
      if (v.retry) hint();
      await page.readLocalEvents(response, signal, frame => event(v, frame));
    } catch (_) { /* EOF and transport errors resume from the same cursor. */ }
    if (view !== v) return;
    hint(t('侧聊连接中断，正在重连…'));
    v.retry = setTimeout(() => stream(v), 3000);
  }
  function monitor(v) {
    clearTimeout(v.poll);
    const id = v.requestId;
    v.poll = setTimeout(async () => {
      try {
        const run = await api(v, `${v.side}/runs/${enc(id)}/status`);
        if (view !== v || id !== v.requestId) return;
        // A missed terminal control frame has no cursor. Recover the final history.
        if (run.status !== 'running') return refresh();
      } catch (_) { /* retry while the run is live */ }
      if (view === v && id === v.requestId) monitor(v);
    }, 5000);
  }
  async function history(v) {
    const threads = await api(v, `/threads?kind=side&parentThreadId=${enc(session.threadId)}`);
    if (threads.length) {
      v.side = `/threads/${enc(threads[0].id)}`;
      const data = await api(v, v.side);
      if (data.workspaceId && data.workspaceId !== session.workspaceId) throw new Error(t('侧聊工作区不匹配'));
      for (const item of data.messages || []) {
        if (['user', 'assistant'].includes(item.role) && item.content) message(item.role, item.content);
      }
      v.after = Number(data.connectorSequence || 0);
      if (data.latestRun?.status === 'running') {
        api(v, `${v.side}/pending`).then(pending => {
          if (view === v && v.requestId && pending.approvals?.length) event(v, { kind: 'approval.requested' });
        }).catch(() => {});
        v.requestId = data.latestRun.request_id;
        if ($('Messages').lastElementChild?.dataset.role === 'assistant') v.answer = $('Messages').lastElementChild;
        monitor(v);
      }
      status(v, data.latestRun?.status);
      stream(v);
    } else {
      const empty = document.createElement('p');
      empty.className = 'ba-rp-empty';
      empty.textContent = t('发送消息开始侧聊，不会影响主对话上下文');
      $('Messages').append(empty);
    }
    v.ready = true;
  }
  $('Form').onsubmit = e => {
    e.preventDefault();
    const prompt = $('Prompt').value.trim();
    if (!prompt || !view?.ready || view.requestId) return;
    return task(async v => {
      $('Send').disabled = true;
      if (!v.side) {
        const data = await api(v, `/${enc(connector.id)}/sessions`, {
          kind: 'side', parentThreadId: session.threadId, workspaceId: session.workspaceId, mode: 'code',
        });
        v.side = `/threads/${enc(data.id)}`;
        v.after = 0;
        stream(v);
      }
      const requestId = `req_${crypto.randomUUID()}`;
      v.requestId = requestId;
      v.echo = prompt;
      v.answer = null;
      const node = message('user', prompt);
      $('RunStatus').textContent = '';
      try {
        const run = await api(v, `${v.side}/runs`, { prompt, requestId });
        if ($('Prompt').value.trim() === prompt) $('Prompt').value = '';
        if (v.requestId === requestId) {
          if (run.status === 'running') monitor(v);
          else status(v, run.status);
        }
      } catch (error) {
        if (view === v) { node.remove(); status(v, 'failed'); }
        throw error;
      }
    });
  };
  $('Stop').onclick = () => task(async v => {
    if (v.requestId) await api(v, `${v.side}/runs/${enc(v.requestId)}/cancel`, {});
  });
  $('Prompt').onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('Form').requestSubmit(); }
  };
  toggleButton.onclick = toggle;
  $('Close').onclick = close;
  $('Remove').onclick = removeTab;
  $('Refresh').onclick = refresh;
  $('Add').onchange = e => { open(e.target.value); e.target.value = ''; };
  document.addEventListener('keydown', e => {
    if ($('Shell')?.contains?.(e.target)) return;
    if (!connector || e.isComposing || e.altKey || e.metaKey) return;
    const key = e.key.toLowerCase();
    if (e.ctrlKey && key === 'i') { e.preventDefault(); toggle(); return; }
    if (panel.hidden || !panel.contains(e.target)) return;
    if (e.ctrlKey && key === 'w') removeTab();
    else if (e.ctrlKey && key === 'g') toggleButton.focus();
    else if (e.ctrlKey && key === 'c' && active === 'chat' && view?.requestId && !window.getSelection().toString() && e.target.selectionStart === e.target.selectionEnd) $('Stop').click();
    else if (key === 'escape') close();
    else if (key === 'tab' && (e.ctrlKey || $('Tabs').contains(e.target)) && tabs.size > 1) {
      const list = [...tabs];
      open(list[(list.indexOf(active) + (e.shiftKey ? -1 : 1) + list.length) % list.length]);
      $(`Tab-${active}`).focus();
    } else return;
    e.preventDefault();
  });
  window.addEventListener('beforeunload', e => {
    if (dirty() || drafts.size) { e.preventDefault(); e.returnValue = ''; }
  });
  window.BaRightPanel = { sync, open, close, toggle, refresh, openFile };
})();
