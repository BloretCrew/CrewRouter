(function () {
  'use strict';
  let loading;
  function load(name) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `/vendor/xterm-5.5.0/${name}.js`;
      script.onload = resolve;
      script.onerror = () => reject(new Error(t('终端组件加载失败')));
      document.head.append(script);
    });
  }
  function mount({ page, connector, base, signal }) {
    const get = suffix => document.getElementById(`baRp${suffix}`);
    const host = get('Shell'), start = get('StartShell'), end = get('EndShell');
    const status = get('ShellStatus');
    let current;
    function controls(running, text) {
      start.disabled = start.hidden = running;
      end.hidden = host.hidden = !running;
      get('Refresh').disabled = running;
      status.textContent = text;
    }
    function finish(job, text) {
      if (current !== job) return;
      current = null;
      job.abort.abort();
      job.observer?.disconnect();
      job.term?.dispose();
      host.replaceChildren();
      controls(false, text);
      if (job.url) fetch(`${job.url}/close`, { method: 'POST', headers: job.headers, body: '{}', keepalive: true }).catch(() => {});
    }
    controls(false, '');
    const close = () => { if (current) finish(current, t('终端已关闭')); };
    end.onclick = close;
    signal.addEventListener('abort', close, { once: true });
    window.addEventListener('pagehide', close, { signal });
    start.onclick = async () => {
      if (current || signal.aborted) return;
      if (!confirm(`${t('将在以下设备上打开真实 Shell，命令以该设备的 Blora 用户身份运行：')}\n${connector.name || connector.id}\n${t('切换面板、断线或空闲超时将结束终端。')}`)) return;
      const job = current = { abort: new AbortController() };
      const options = { signal: job.abort.signal, credentials: 'same-origin' };
      start.disabled = true;
      try {
        const auth = await window.BloraStepUp.prompt('connector.terminal');
        if (!auth?.active) throw new Error(t('已取消二次验证'));
        loading ||= load('xterm').then(() => load('addon-fit')).catch(error => { loading = null; throw error; });
        await loading;
        job.headers = await page.csrfHeaders({ 'Content-Type': 'application/json' });
        if (current !== job) return;
        const post = async (url, body) => {
          const response = await fetch(url, { ...options, method: 'POST', headers: job.headers, body: JSON.stringify(body) });
          if (!response.ok) throw new Error(t('终端请求失败，请检查授权与设备连接'));
          return response.json();
        };
        controls(true, connector.name || connector.id);
        const term = job.term = new window.Terminal({ fontSize: 13, scrollback: 2000, disableStdin: true,
          theme: { background: '#111720' } });
        const fit = new window.FitAddon.FitAddon();
        term.loadAddon(fit);
        term.open(host);
        const resize = () => {
          const dimensions = fit.proposeDimensions();
          if (dimensions) term.resize(Math.max(20, Math.min(240, dimensions.cols)), Math.max(5, Math.min(100, dimensions.rows)));
        };
        resize();
        const { terminalId } = await post(`${base}/open`, { cols: term.cols, rows: term.rows });
        if (current !== job) return;
        if (!terminalId || !/^[a-zA-Z0-9_-]+$/.test(terminalId)) throw new Error(t('终端标识无效'));
        job.url = `${base}/${terminalId}`;
        const response = await fetch(`${job.url}/events`, { ...options, headers: { Accept: 'text/event-stream' } });
        if (!response.ok) throw new Error(t('终端连接失败'));
        if (current !== job) return;
        // One ordered writer; never replay keystrokes after an ambiguous network failure.
        let pending = '', size, writing = false;
        async function flush() {
          if (writing) return;
          writing = true;
          try {
            while (current === job && (size || pending)) {
              if (size) {
                const next = size;
                size = null;
                await post(`${job.url}/resize`, next);
              } else {
                const data = Array.from(pending).slice(0, 1024).join('');
                pending = pending.slice(data.length);
                await post(`${job.url}/input`, { data });
              }
            }
          } catch (error) { finish(job, error.message); }
          finally { writing = false; }
        }
        term.onData(data => {
          pending += data;
          if (pending.length > 65536) return finish(job, t('输入过长，终端已关闭'));
          flush();
        });
        term.onResize(({ cols, rows }) => { size = { cols, rows }; flush(); });
        job.observer = new ResizeObserver(resize);
        job.observer.observe(host);
        term.options.disableStdin = false;
        term.focus();
        await page.readLocalEvents(response, options.signal, frame => {
          if (current !== job) return;
          if (frame.kind === 'terminal.output') term.write(Uint8Array.from(atob(frame.data), c => c.charCodeAt(0)));
          if (frame.kind === 'terminal.exit') finish(job, `${t('终端已退出')} ${frame.exitCode ?? ''}`);
        });
        finish(job, t('终端连接已断开'));
      } catch (error) { finish(job, error.message); }
    };
  }
  window.BaPty = { mount };
})();
