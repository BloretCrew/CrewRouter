// public/js/app/suites.js — 生态套件（MCP / CLI / Desktop / Helper / SDK / DSH）直观展示与接入生成器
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
    { id: 'claude', mono: 'CL', label: 'Claude Code', harnessId: 'claude-code' },
    { id: 'cursor', mono: 'CU', label: 'Cursor', harnessId: 'cursor' },
    { id: 'codex', mono: 'CX', label: 'Codex CLI', harnessId: 'codex' },
    { id: 'opencode', mono: 'OC', label: 'OpenCode', harnessId: 'opencode' },
    { id: 'gemini', mono: 'GE', label: 'Gemini CLI', harnessId: 'gemini-cli' },
  ];

  function getMcpSnippet(client, mcpUrl) {
    switch (client) {
      case 'cursor':
        return {
          title: '~/.cursor/mcp.json',
          code: JSON.stringify({ mcpServers: { crewrouter: { type: 'http', url: mcpUrl } } }, null, 2),
        };
      case 'codex':
        return {
          title: '~/.codex/config.toml',
          code: `[mcp_servers.crewrouter]\nurl = "${mcpUrl}"`,
        };
      case 'opencode':
        return {
          title: '~/.config/opencode/opencode.json',
          code: JSON.stringify({ mcp: { crewrouter: { type: 'remote', url: mcpUrl, enabled: true } } }, null, 2),
        };
      case 'gemini':
        return {
          title: '~/.gemini/settings.json',
          code: JSON.stringify({ mcpServers: { crewrouter: { type: 'http', url: mcpUrl } } }, null, 2),
        };
      case 'claude':
      default:
        return {
          title: '~/.claude.json',
          code: JSON.stringify({ mcpServers: { crewrouter: { type: 'http', url: mcpUrl } } }, null, 2),
        };
    }
  }

  function buildSuitesCatalog(origin) {
    const mcpUrl = `${origin}/mcp`;
    return [
      {
        id: 'mcp',
        category: 'mcp',
        badge: '远程协议 · 零本地安装',
        tone: 'blue',
        svg: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
        name: 'CrewRouter MCP',
        subtitle: '在 AI 客户端中直接通过自然语言切换模型、管理 Key、查询用量或调用 CR 全部 475+ 接口。',
        chips: ['模型热切换', 'OAuth 自动授权', '475+ 契约接口', '高危两步确认'],
        commands: [
          { label: 'MCP 端点', value: mcpUrl },
        ],
        link: { label: 'OAuth 发现元数据', href: `${origin}/.well-known/oauth-protected-resource` },
        meta: 'Streamable HTTP',
      },
      {
        id: 'cli',
        category: 'cli',
        badge: '命令行 & 全屏 TUI',
        tone: 'emerald',
        svg: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>',
        name: 'CrewRouter CLI (cr)',
        subtitle: '终端控制台与全屏 TUI，支持 OAuth 设备码登录、服务启停及一键把 MCP 写入本地客户端。',
        chips: ['全屏 TUI', 'Harness 一键接入', 'OAuth 设备码', '服务托管'],
        commands: [
          { label: '安装 CLI', value: 'npm install -g @bloret-crew/crewrouter@beta' },
          { label: '连接实例', value: `cr connect ${origin} && cr login --oauth` },
        ],
        link: { label: 'CLI 使用文档', href: 'https://github.com/BloretCrew/CrewRouter/blob/main/docs/cli.md' },
        meta: '@bloret-crew/crewrouter',
      },
      {
        id: 'desktop',
        category: 'desktop',
        badge: '跨平台桌面端',
        tone: 'amber',
        svg: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>',
        name: 'CrewRouter Desktop',
        subtitle: '独立桌面应用，支持 LOCAL 本机网关模式与远程连接，内置 PassPort 授权与托盘常驻。',
        chips: ['LOCAL 本机网关', 'PassPort 授权', '系统托盘', '桌面实时看板'],
        commands: [
          { label: '源码运行', value: 'cd CrewRouter-Desktop && npm start' },
        ],
        link: { label: '下载发行版', href: 'https://github.com/BloretCrew/CrewRouter/releases' },
        meta: 'Electron Desktop',
      },
      {
        id: 'helper',
        category: 'desktop',
        badge: '客户端伴侣',
        tone: 'slate',
        svg: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
        name: 'CrewRouter Helper',
        subtitle: '后台轻量伴侣进程，安全采集本地编码工具活动事件并同步至控制台实时看板。',
        chips: ['最小权限 Scope', '活动归因上报', '低内存常驻'],
        commands: [
          { label: '上报接口', value: `${origin}/api/client-events` },
        ],
        link: { label: '查看源码目录', href: 'https://github.com/BloretCrew/CrewRouter/tree/main/CrewRouterHelper' },
        meta: 'events:report',
      },
      {
        id: 'sdk',
        category: 'sdk',
        badge: '多语言 SDK',
        tone: 'indigo',
        svg: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/></svg>',
        name: 'CrewRouter SDK',
        subtitle: '覆盖 TypeScript、Python、Go 与 Node 嵌入式网关，提供强类型契约、SSE 流式解析与重试。',
        chips: ['TypeScript Beta', 'Python / Go', 'Embedded 网关', '475+ 契约'],
        commands: [
          { label: 'TS / Node', value: 'npm install @bloret-crew/crewrouter-sdk@beta' },
          { label: 'Python', value: 'pip install -e ./sdk/python' },
        ],
        link: { label: 'SDK 契约与文档', href: 'https://github.com/BloretCrew/CrewRouter/tree/main/sdk' },
        meta: 'TS · Py · Go',
      },
      {
        id: 'dsh-plugin',
        category: 'sdk',
        badge: 'Profile 集成插件',
        tone: 'rose',
        svg: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>',
        name: 'DSH CrewRouter 插件',
        subtitle: '向 DSH Profile 自动注入 CrewRouter 网关与模型能力，免去手动配置环境变量。',
        chips: ['Profile 联动', '一键安装', '自动检测'],
        commands: [
          { label: '安装命令', value: 'cr dsh-plugin install --profile standard' },
        ],
        link: null,
        meta: '@bloret-crew/dsh-crewrouter',
      },
    ];
  }

  Object.assign(parts, {
    loadSuites() {
      const origin = currentOrigin();
      const mcpUrl = `${origin}/mcp`;
      const urlEl = document.getElementById('suitesMcpUrlDisplay');
      if (urlEl) urlEl.textContent = mcpUrl;

      this._suitesCategory = this._suitesCategory || 'all';
      this._suitesMcpClient = this._suitesMcpClient || 'claude';
      this._renderSuitesQuickConfig();
      this._renderSuites();
    },

    filterSuites(category) {
      this._suitesCategory = category || 'all';
      document.querySelectorAll('#suitesFilterBar .suite-filter-chip').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.category === this._suitesCategory);
      });
      this._renderSuites();
    },

    selectSuiteMcpClient(client) {
      this._suitesMcpClient = client || 'claude';
      this._renderSuitesQuickConfig();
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
          btn.textContent = typeof t === 'function' ? t('已复制') : '已复制';
          setTimeout(() => { btn.textContent = prev; }, 1600);
        }
        if (typeof this.showToast === 'function') {
          this.showToast(typeof t === 'function' ? t('已复制到剪贴板') : '已复制到剪贴板', 'success');
        }
      } catch {
        if (typeof this.showToast === 'function') {
          this.showToast('复制失败，请手动选中复制', 'error');
        }
      }
    },

    _renderSuitesQuickConfig() {
      const tabsEl = document.getElementById('suitesClientTabs');
      const titleEl = document.getElementById('suitesCodeFileTitle');
      const codeEl = document.getElementById('suitesCodeContent');
      const cliEl = document.getElementById('suitesCliShortcutCmd');
      if (!tabsEl || !codeEl) return;

      const origin = currentOrigin();
      const mcpUrl = `${origin}/mcp`;
      const activeId = this._suitesMcpClient || 'claude';
      const activeClient = MCP_CLIENTS.find((c) => c.id === activeId) || MCP_CLIENTS[0];
      const snippet = getMcpSnippet(activeId, mcpUrl);

      tabsEl.innerHTML = MCP_CLIENTS.map((c) => `
        <button type="button" class="suites-client-tab ${c.id === activeId ? 'active' : ''}" data-qc-client="${c.id}">
          <span class="suites-client-mono">${esc(c.mono)}</span>
          <span>${esc(c.label)}</span>
        </button>
      `).join('');

      tabsEl.querySelectorAll('[data-qc-client]').forEach((btn) => {
        btn.addEventListener('click', () => this.selectSuiteMcpClient(btn.dataset.qcClient));
      });

      if (titleEl) titleEl.textContent = snippet.title;
      codeEl.textContent = snippet.code;
      if (cliEl) cliEl.textContent = `cr harness install ${activeClient.harnessId} --url ${origin}`;
    },

    _renderSuites() {
      const container = document.getElementById('suitesGrid');
      if (!container) return;

      const origin = currentOrigin();
      const category = this._suitesCategory || 'all';
      const catalog = buildSuitesCatalog(origin).filter((item) => category === 'all' || item.category === category);

      container.innerHTML = catalog.map((suite) => {
        const chipsHtml = suite.chips.map((c) => `<span class="suite-feature-chip">${esc(c)}</span>`).join('');
        const cmdsHtml = suite.commands.map((cmd, idx) => `
          <div class="suite-cmd-box">
            <code>${esc(cmd.value)}</code>
            <button type="button" class="blora-button blora-button--ghost" data-size="sm" data-suite-copy="${esc(suite.id)}:${idx}">复制</button>
          </div>
        `).join('');

        return `
          <article class="suite-card" data-suite-id="${esc(suite.id)}">
            <div class="suite-card-top">
              <div style="display:flex;align-items:center;gap:12px;">
                <span class="suite-icon-box suite-icon-box--${esc(suite.tone)}" aria-hidden="true">${suite.svg}</span>
                <div>
                  <h3 class="suite-card-title">${esc(suite.name)}</h3>
                  <span class="suite-badge" style="margin-top:4px;">${esc(suite.badge)}</span>
                </div>
              </div>
            </div>
            <p class="suite-card-desc">${esc(suite.subtitle)}</p>
            <div class="suite-feature-chips">${chipsHtml}</div>
            <div class="suite-cmd-block">${cmdsHtml}</div>
            <div class="suite-card-foot">
              <span style="font-size:11.5px;color:var(--lg-fg-secondary);">${esc(suite.meta)}</span>
              ${suite.link ? `<a class="suite-link" href="${esc(suite.link.href)}" target="_blank" rel="noopener noreferrer">${esc(suite.link.label)} ↗</a>` : '<span></span>'}
            </div>
          </article>
        `;
      }).join('');

      const mapById = new Map(catalog.map((s) => [s.id, s]));
      container.querySelectorAll('[data-suite-copy]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const [id, idx] = String(btn.dataset.suiteCopy || '').split(':');
          const item = mapById.get(id);
          const cmd = item?.commands?.[Number(idx)];
          if (cmd) this.copySuiteValue(cmd.value, btn);
        });
      });
    },
  });
})(window.CONSOLE_PARTS = window.CONSOLE_PARTS || {});
