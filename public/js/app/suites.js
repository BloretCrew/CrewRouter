// public/js/app/suites.js — 生态套件（全量概览 + 详情子页）
(function (parts) {
  'use strict';

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function currentOrigin() {
    if (typeof window !== 'undefined' && window.location && window.location.origin) {
      return window.location.origin.replace(/\/+$/, '');
    }
    return 'https://your-crewrouter-host';
  }

  const MCP_CLIENTS = [
    { id: 'claude', label: 'Claude Code', harnessId: 'claude-code' },
    { id: 'cursor', label: 'Cursor', harnessId: 'cursor' },
    { id: 'codex', label: 'Codex CLI', harnessId: 'codex' },
    { id: 'opencode', label: 'OpenCode', harnessId: 'opencode' },
    { id: 'gemini', label: 'Gemini CLI', harnessId: 'gemini-cli' },
  ];

  function getMcpSnippet(client, mcpUrl) {
    switch (client) {
      case 'cursor':
        return {
          file: '~/.cursor/mcp.json',
          code: JSON.stringify({ mcpServers: { crewrouter: { type: 'http', url: mcpUrl } } }, null, 2),
        };
      case 'codex':
        return {
          file: '~/.codex/config.toml',
          code: `[mcp_servers.crewrouter]\nurl = "${mcpUrl}"`,
        };
      case 'opencode':
        return {
          file: '~/.config/opencode/opencode.json',
          code: JSON.stringify({ mcp: { crewrouter: { type: 'remote', url: mcpUrl, enabled: true } } }, null, 2),
        };
      case 'gemini':
        return {
          file: '~/.gemini/settings.json',
          code: JSON.stringify({ mcpServers: { crewrouter: { type: 'http', url: mcpUrl } } }, null, 2),
        };
      case 'claude':
      default:
        return {
          file: '~/.claude.json',
          code: JSON.stringify({ mcpServers: { crewrouter: { type: 'http', url: mcpUrl } } }, null, 2),
        };
    }
  }

  function buildSuites(origin) {
    const mcpUrl = `${origin}/mcp`;
    return [
      {
        id: 'mcp',
        name: 'CrewRouter MCP',
        tag: 'Streamable HTTP',
        summary: t('只填服务端地址即可接入，支持 OAuth 自动授权与模型切换'),
        svg: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
        rows: [
          { label: t('MCP 地址'), code: mcpUrl },
          { label: t('OAuth 发现'), code: `${origin}/.well-known/oauth-protected-resource` },
        ],
        notes: [
          t('支持 Claude Code、Cursor、Codex、OpenCode、Gemini CLI 等客户端，本地无需安装 CLI。'),
          t('首次连接未带令牌时自动引导浏览器 OAuth 2.0 授权，也可通过 Header 传入 API Key。'),
          t('内置模型热切换（request-model-bindings / harness-models）、Key 与用量管理及全量契约调用。'),
        ],
        hasMcpSnippets: true,
        links: [
          { label: t('查看 OAuth 元数据'), href: `${origin}/.well-known/oauth-protected-resource` },
        ],
      },
      {
        id: 'cli',
        name: 'CrewRouter CLI',
        tag: 'cr / TUI',
        summary: t('终端命令行与全屏 TUI，支持接入本地 Harness'),
        svg: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>',
        rows: [
          { label: t('安装 CLI'), code: 'npm install -g @bloret-crew/crewrouter@beta' },
          { label: t('连接实例'), code: `cr connect ${origin} && cr login --oauth` },
          { label: t('接入本地客户端'), code: `cr harness install claude-code --url ${origin}` },
        ],
        notes: [
          t('提供与网页端一致的全屏 TUI 控制台，以及非交互式 --json 输出模式。'),
          t('支持在 TUI 的「接入 Harness」页面中探测并配置本地客户端。'),
        ],
        links: [
          { label: t('CLI 文档'), href: 'https://github.com/BloretCrew/CrewRouter/blob/main/docs/cli.md' },
        ],
      },
      {
        id: 'desktop',
        name: 'CrewRouter Desktop',
        tag: t('桌面应用'),
        summary: t('跨平台桌面客户端，支持本机网关运行与 PassPort 登录'),
        svg: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>',
        rows: [
          { label: t('源码启动'), code: 'cd CrewRouter-Desktop && npm start' },
        ],
        notes: [
          t('支持独立本机运行（LOCAL 模式），配置与 API Key 均保存在本地。'),
          t('集成 Bloret PassPort 登录与系统托盘快捷状态。'),
        ],
        links: [
          { label: t('下载发行版'), href: 'https://github.com/BloretCrew/CrewRouter/releases' },
        ],
      },
      {
        id: 'helper',
        name: 'CrewRouter Helper',
        tag: t('客户端伴侣'),
        summary: t('上报本地工具调用活动，驱动实时活动看板'),
        svg: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
        rows: [
          { label: t('事件上报端点'), code: `${origin}/api/client-events` },
        ],
        notes: [
          t('通过最小权限 Scope（events:report）授权绑定账户。'),
          t('配合统计页面的实时活动看板展示各客户端连接状态。'),
        ],
        links: [
          { label: t('查看源码目录'), href: 'https://github.com/BloretCrew/CrewRouter/tree/main/CrewRouterHelper' },
        ],
      },
      {
        id: 'sdk',
        name: 'CrewRouter SDK',
        tag: 'TS / Python / Go',
        summary: t('多语言客户端与 Node 嵌入式网关 SDK'),
        svg: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/></svg>',
        rows: [
          { label: 'TypeScript SDK', code: 'npm install @bloret-crew/crewrouter-sdk@beta' },
          { label: 'Python SDK', code: 'pip install -e ./sdk/python' },
          { label: t('Node 嵌入式'), code: "require('crewrouter/embedded')" },
        ],
        notes: [
          t('基于 OpenAPI 与 475+ Operation 契约生成，包含流式解析、重试与管理接口。'),
        ],
        links: [
          { label: t('SDK 源码与契约'), href: 'https://github.com/BloretCrew/CrewRouter/tree/main/sdk' },
        ],
      },
      {
        id: 'dsh-plugin',
        name: t('DSH 插件'),
        tag: '@bloret-crew/dsh-crewrouter',
        summary: t('为 DSH Profile 自动注入 CrewRouter 网关配置'),
        svg: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>',
        rows: [
          { label: t('安装到 Profile'), code: 'cr dsh-plugin install --profile standard' },
          { label: t('查看状态'), code: 'cr dsh-plugin status' },
        ],
        notes: [
          t('自动写入对应 DSH Profile 的依赖声明，避免手动配置环境变量。'),
        ],
        links: [],
      },
    ];
  }

  function suiteBloraIntroHtml() {
    const repoUrl = 'https://github.com/BloretCrew/Blora-Agent';
    return `
      <div class="suites-blora-intro__copy">
        <div class="suites-blora-intro__head">
          <img class="suites-blora-intro__avatar" src="/icons/Bloriko.jpg" alt="" width="46" height="46" loading="lazy" decoding="async">
          <div class="suites-blora-intro__heading">
            <span class="suites-blora-intro__eyebrow">${esc(t('本地优先 Agent Harness'))}</span>
            <h3 class="suites-blora-intro__title" id="suitesBloraIntroTitle">Blora Agent</h3>
          </div>
        </div>
        <p class="suites-blora-intro__desc">${esc(t('从零实现的本地优先 Agent Harness，覆盖 Code、Work 与 Agent 三种工作模式，提供 CLI、TUI、Web 与 Desktop 客户端，可直接接入 CrewRouter 作为模型网关。'))}</p>
        <div class="suites-blora-intro__actions">
          <a class="blora-button" data-variant="primary" data-size="sm" href="${repoUrl}" target="_blank" rel="noopener noreferrer">${esc(t('前往 GitHub 仓库'))} ↗</a>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.navigateTo('bloraAgent')">${esc(t('打开 Blora Agent'))}</button>
        </div>
      </div>
      <a class="suites-blora-intro__figure" href="${repoUrl}" target="_blank" rel="noopener noreferrer" aria-label="${esc(t('前往 GitHub 仓库'))}">
        <picture>
          <source srcset="/assets/blora-agent/readme-banner.webp" type="image/webp">
          <img src="/assets/blora-agent/readme-banner.png" alt="${esc(t('Blora Agent 界面预览'))}" width="1087" height="824" loading="lazy" decoding="async">
        </picture>
      </a>
    `;
  }

  Object.assign(parts, {
    loadSuites() {
      const origin = currentOrigin();
      const mcpUrlEl = document.getElementById('suitesMcpQuickUrl');
      if (mcpUrlEl) mcpUrlEl.textContent = `${origin}/mcp`;

      this._activeSuiteId = this._activeSuiteId || null;
      this._suitesMcpClient = this._suitesMcpClient || 'claude';
      this._renderSuitesView();
    },

    openSuiteDetail(suiteId) {
      this._activeSuiteId = suiteId || null;
      this._renderSuitesView();
    },

    closeSuiteDetail() {
      this._activeSuiteId = null;
      this._renderSuitesView();
    },

    selectSuiteMcpClient(client) {
      this._suitesMcpClient = client || 'claude';
      this._renderSuitesView();
    },

    async copySuiteValue(value, btn) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(value);
        } else {
          const ta = document.createElement('textarea');
          ta.value = value;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        if (btn) {
          const prev = btn.textContent;
          btn.textContent = typeof t === 'function' ? t('已复制') : t('已复制');
          setTimeout(() => { btn.textContent = prev; }, 1400);
        }
        if (typeof this.showToast === 'function') {
          this.showToast(typeof t === 'function' ? t('已复制到剪贴板') : t('已复制到剪贴板'), 'success');
        }
      } catch {
        if (typeof this.showToast === 'function') {
          this.showToast(t('复制失败，请手动选中复制'), 'error');
        }
      }
    },

    _renderSuitesView() {
      const overviewEl = document.getElementById('suitesOverview');
      const detailEl = document.getElementById('suitesDetail');
      const gridEl = document.getElementById('suitesGrid');
      if (!overviewEl || !detailEl || !gridEl) return;

      const origin = currentOrigin();
      const suites = buildSuites(origin);

      // 顶部 Blora Agent 介绍分区（固定在套件总览最上方）
      let bloraIntroEl = overviewEl.querySelector(':scope > .suites-blora-intro');
      if (!bloraIntroEl) {
        bloraIntroEl = document.createElement('section');
        bloraIntroEl.className = 'suites-blora-intro';
        bloraIntroEl.setAttribute('aria-labelledby', 'suitesBloraIntroTitle');
        overviewEl.insertBefore(bloraIntroEl, overviewEl.firstChild);
      }
      const bloraIntroHtml = suiteBloraIntroHtml();
      if (bloraIntroEl._innerHtml !== bloraIntroHtml) {
        bloraIntroEl.innerHTML = bloraIntroHtml;
        bloraIntroEl._innerHtml = bloraIntroHtml;
      }

      // 渲染总览（全部展示，无分页）
      gridEl.innerHTML = suites.map((s) => `
        <button type="button" class="suite-item-card" data-suite-open="${esc(s.id)}">
          <span class="suite-item-icon" aria-hidden="true">${s.svg}</span>
          <span class="suite-item-body">
            <span class="suite-item-head">
              <strong>${esc(s.name)}</strong>
              <span class="suite-item-tag">${esc(s.tag)}</span>
            </span>
            <small>${esc(s.summary)}</small>
          </span>
          <span class="suite-item-arrow" aria-hidden="true">›</span>
        </button>
      `).join('');

      gridEl.querySelectorAll('[data-suite-open]').forEach((el) => {
        el.addEventListener('click', () => this.openSuiteDetail(el.dataset.suiteOpen));
      });

      const active = this._activeSuiteId ? suites.find((s) => s.id === this._activeSuiteId) : null;
      if (!active) {
        overviewEl.hidden = false;
        detailEl.hidden = true;
        return;
      }

      overviewEl.hidden = true;
      detailEl.hidden = false;

      const rowsHtml = active.rows.map((r, idx) => `
        <div class="suites-group-row">
          <span class="suites-row-key">${esc(r.label)}</span>
          <div class="suites-row-val">
            <code>${esc(r.code)}</code>
            <button type="button" class="blora-button blora-button--ghost" data-size="sm" data-detail-copy="${idx}">${t('复制')}</button>
          </div>
        </div>
      `).join('');

      let mcpBlockHtml = '';
      if (active.hasMcpSnippets) {
        const activeClientId = this._suitesMcpClient || 'claude';
        const activeClient = MCP_CLIENTS.find((c) => c.id === activeClientId) || MCP_CLIENTS[0];
        const snippet = getMcpSnippet(activeClientId, `${origin}/mcp`);
        const cliCmd = `cr harness install ${activeClient.harnessId} --url ${origin}`;
        mcpBlockHtml = `
          <div class="suites-group">
            <div class="suites-client-tabs">
              ${MCP_CLIENTS.map((c) => `
                <button type="button" class="suites-client-tab ${c.id === activeClientId ? 'active' : ''}" data-mcp-tab="${c.id}">${esc(c.label)}</button>
              `).join('')}
            </div>
            <div class="suites-code-wrap">
              <div class="suites-code-meta">
                <span>${esc(snippet.file)}</span>
                <button type="button" class="blora-button blora-button--ghost" data-size="sm" data-copy-snippet="1">${t('复制配置')}</button>
              </div>
              <pre class="suites-code-pre"><code>${esc(snippet.code)}</code></pre>
            </div>
            <div class="suites-group-row">
              <span class="suites-row-key">${t('CLI 写入')}</span>
              <div class="suites-row-val">
                <code>${esc(cliCmd)}</code>
                <button type="button" class="blora-button blora-button--ghost" data-size="sm" data-copy-cli="1">${t('复制')}</button>
              </div>
            </div>
          </div>
        `;
      }

      const notesHtml = active.notes?.length ? `
        <div class="suites-group">
          <ul class="suites-note-list">
            ${active.notes.map((n) => `<li>${esc(n)}</li>`).join('')}
          </ul>
        </div>
      ` : '';

      const linksHtml = active.links?.length ? `
        <div class="suites-group">
          ${active.links.map((l) => `
            <div class="suites-group-row">
              <span class="suites-row-key">${esc(l.label)}</span>
              <a class="blora-button blora-button--ghost" data-size="sm" href="${esc(l.href)}" target="_blank" rel="noopener noreferrer">${t('打开 ↗')}</a>
            </div>
          `).join('')}
        </div>
      ` : '';

      detailEl.innerHTML = `
        <div class="suites-detail-nav">
          <button type="button" class="suites-back-btn" id="suitesBackBtn">${t('‹ 返回套件')}</button>
        </div>
        <div class="suites-detail-header">
          <span class="suite-item-icon" aria-hidden="true">${active.svg}</span>
          <div>
            <h2 class="suites-detail-title">${esc(active.name)}</h2>
            <p class="suites-detail-desc">${esc(active.summary)}</p>
          </div>
        </div>
        <div class="suites-group">${rowsHtml}</div>
        ${mcpBlockHtml}
        ${notesHtml}
        ${linksHtml}
      `;

      detailEl.querySelector('#suitesBackBtn')?.addEventListener('click', () => this.closeSuiteDetail());
      detailEl.querySelectorAll('[data-detail-copy]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const r = active.rows[Number(btn.dataset.detailCopy)];
          if (r) this.copySuiteValue(r.code, btn);
        });
      });
      detailEl.querySelectorAll('[data-mcp-tab]').forEach((btn) => {
        btn.addEventListener('click', () => this.selectSuiteMcpClient(btn.dataset.mcpTab));
      });
      detailEl.querySelector('[data-copy-snippet]')?.addEventListener('click', (e) => {
        const snippet = getMcpSnippet(this._suitesMcpClient || 'claude', `${origin}/mcp`);
        this.copySuiteValue(snippet.code, e.currentTarget);
      });
      detailEl.querySelector('[data-copy-cli]')?.addEventListener('click', (e) => {
        const activeClient = MCP_CLIENTS.find((c) => c.id === (this._suitesMcpClient || 'claude')) || MCP_CLIENTS[0];
        this.copySuiteValue(`cr harness install ${activeClient.harnessId} --url ${origin}`, e.currentTarget);
      });
    },
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
