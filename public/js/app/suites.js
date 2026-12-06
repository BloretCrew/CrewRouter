// public/js/app/suites.js — 生态套件（MCP / CLI / Desktop / Helper / SDK / DSH）展示与快速接入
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

  function getMcpSnippet(client, mcpUrl) {
    switch (client) {
      case 'cursor':
        return {
          title: '~/.cursor/mcp.json',
          code: JSON.stringify({
            mcpServers: {
              crewrouter: { type: 'http', url: mcpUrl },
            },
          }, null, 2),
        };
      case 'codex':
        return {
          title: '~/.codex/config.toml',
          code: `[mcp_servers.crewrouter]\nurl = "${mcpUrl}"`,
        };
      case 'opencode':
        return {
          title: '~/.config/opencode/opencode.json',
          code: JSON.stringify({
            mcp: {
              crewrouter: { type: 'remote', url: mcpUrl, enabled: true },
            },
          }, null, 2),
        };
      case 'gemini':
        return {
          title: '~/.gemini/settings.json',
          code: JSON.stringify({
            mcpServers: {
              crewrouter: { type: 'http', url: mcpUrl },
            },
          }, null, 2),
        };
      case 'claude':
      default:
        return {
          title: '~/.claude.json（或 claude mcp add）',
          code: JSON.stringify({
            mcpServers: {
              crewrouter: { type: 'http', url: mcpUrl },
            },
          }, null, 2),
        };
    }
  }

  function buildSuitesCatalog(origin) {
    const mcpUrl = `${origin}/mcp`;
    return [
      {
        id: 'mcp',
        category: 'mcp',
        badge: '远程 MCP · 零本地安装',
        tone: 'blue',
        icon: 'plug-connected-20-regular',
        name: 'CrewRouter MCP',
        subtitle: '内置于服务端的 Streamable HTTP MCP，支持 OAuth 2.0 自动弹窗授权与 API Key 直连。',
        highlights: [
          '仅填一个地址即可接入，无需在本地安装 Node 或 CLI',
          '支持网关侧模型热切换、Fusion 融合、Key 管理与用量/会话查询',
          '内置契约引擎覆盖 CR 全量 475+ 接口，高危操作两步确认',
        ],
        commands: [
          { label: '远程 MCP 地址', value: mcpUrl },
          { label: 'CLI 一键接入本地客户端', value: `cr harness install claude-code --url ${origin}` },
        ],
        hasMcpSnippets: true,
        links: [
          { label: 'OAuth 元数据', href: `${origin}/.well-known/oauth-protected-resource`, external: true },
        ],
      },
      {
        id: 'cli',
        category: 'cli',
        badge: '命令行 & TUI',
        tone: 'emerald',
        icon: 'cube-20-regular',
        name: 'CrewRouter CLI (cr)',
        subtitle: '官方终端客户端与全屏 TUI，管理实例、模型、API Key、用量统计与本地 Harness 接入。',
        highlights: [
          '支持 cr connect / cr login --oauth 设备码免密授权',
          '内置全屏 TUI 控制台，与网页端功能一一对应',
          '提供 cr harness 一键探测并写入 Claude Code / Cursor / Codex 配置',
        ],
        commands: [
          { label: '全局安装 (Beta)', value: 'npm install -g @bloret-crew/crewrouter@beta' },
          { label: '连接当前实例', value: `cr connect ${origin} && cr login --oauth` },
        ],
        links: [
          { label: 'CLI 文档', href: 'https://github.com/BloretCrew/CrewRouter/blob/main/docs/cli.md', external: true },
        ],
      },
      {
        id: 'desktop',
        category: 'desktop',
        badge: '桌面应用',
        tone: 'amber',
        icon: 'desktop-20-regular',
        name: 'CrewRouter Desktop',
        subtitle: '跨平台桌面端应用，支持本机独立网关运行（LOCAL）或连接远程团队实例。',
        highlights: [
          '独立桌面窗口与系统托盘集成，开箱即用',
          '内置 Bloret PassPort OAuth 授权，凭据本地安全保存',
          '支持查看实时活动、管理本地模型配置与 API Key',
        ],
        commands: [
          { label: '本地仓库启动', value: 'cd CrewRouter-Desktop && npm start' },
        ],
        links: [
          { label: '下载 Desktop 发行版', href: 'https://github.com/BloretCrew/CrewRouter/releases', external: true },
        ],
      },
      {
        id: 'helper',
        category: 'desktop',
        badge: '客户端伴侣',
        tone: 'slate',
        icon: 'box-20-regular',
        name: 'CrewRouter Helper',
        subtitle: '轻量级客户端事件上报助手，为控制台实时活动看板提供本地工具运行状态。',
        highlights: [
          '通过 OAuth 绑定账户或设备，最小权限仅上报客户端事件',
          '配合 Claude Code / Codex / Cursor 等工具实时展示调用归因',
        ],
        commands: [
          { label: '事件上报端点', value: `${origin}/api/client-events` },
        ],
        links: [
          { label: '查看源码目录', href: 'https://github.com/BloretCrew/CrewRouter/tree/main/CrewRouterHelper', external: true },
        ],
      },
      {
        id: 'sdk',
        category: 'sdk',
        badge: '多语言 SDK',
        tone: 'indigo',
        icon: 'puzzle-piece-20-regular',
        name: 'CrewRouter SDK',
        subtitle: '面向 TypeScript、Python、Go 及 Node 嵌入式场景的官方客户端与网关集成套件。',
        highlights: [
          'TypeScript SDK (@bloret-crew/crewrouter-sdk) 已发布 Beta',
          '提供完整 OpenAI / Anthropic / Gemini 流式解析与管理接口封装',
          '支持 crewrouter/embedded 在 Node 应用中直接嵌入网关',
        ],
        commands: [
          { label: 'TypeScript SDK', value: 'npm install @bloret-crew/crewrouter-sdk@beta' },
          { label: 'Python SDK（仓库源码）', value: 'pip install -e ./sdk/python' },
        ],
        links: [
          { label: 'SDK 契约与文档', href: 'https://github.com/BloretCrew/CrewRouter/tree/main/sdk', external: true },
        ],
      },
      {
        id: 'dsh-plugin',
        category: 'sdk',
        badge: 'DSH 插件',
        tone: 'rose',
        icon: 'cube-20-regular',
        name: 'DSH CrewRouter 插件',
        subtitle: '为 DSH Profile 自动注入 CrewRouter 网关与模型能力（@bloret-crew/dsh-crewrouter）。',
        highlights: [
          '通过 cr dsh-plugin install 一键安装到指定 DSH profile',
          '与 CrewRouter CLI 配置联动，无需手动拼接环境变量',
        ],
        commands: [
          { label: '安装到 DSH Profile', value: 'cr dsh-plugin install --profile standard' },
        ],
        links: [],
      },
    ];
  }

  Object.assign(parts, {
    loadSuites() {
      const container = document.getElementById('suitesGrid');
      const urlEl = document.getElementById('suitesMcpUrlDisplay');
      if (!container) return;

      const origin = currentOrigin();
      const mcpUrl = `${origin}/mcp`;
      if (urlEl) urlEl.textContent = mcpUrl;

      this._suitesCategory = this._suitesCategory || 'all';
      this._suitesMcpClient = this._suitesMcpClient || 'claude';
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
      this._renderSuites();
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

    _renderSuites() {
      const container = document.getElementById('suitesGrid');
      if (!container) return;

      const origin = currentOrigin();
      const mcpUrl = `${origin}/mcp`;
      const category = this._suitesCategory || 'all';
      const activeMcpClient = this._suitesMcpClient || 'claude';
      const catalog = buildSuitesCatalog(origin).filter((item) => category === 'all' || item.category === category);

      container.innerHTML = catalog.map((suite) => {
        const commandsHtml = suite.commands.map((cmd, idx) => `
          <div class="suite-cmd-row">
            <span class="suite-cmd-label">${esc(cmd.label)}</span>
            <div class="suite-cmd-box">
              <code>${esc(cmd.value)}</code>
              <button type="button" class="blora-button blora-button--ghost suite-copy-btn" data-suite-copy="${esc(suite.id)}:${idx}">复制</button>
            </div>
          </div>
        `).join('');

        let mcpSnippetHtml = '';
        if (suite.hasMcpSnippets) {
          const snippet = getMcpSnippet(activeMcpClient, mcpUrl);
          const tabs = [
            { id: 'claude', label: 'Claude Code' },
            { id: 'cursor', label: 'Cursor' },
            { id: 'codex', label: 'Codex' },
            { id: 'opencode', label: 'OpenCode' },
            { id: 'gemini', label: 'Gemini CLI' },
          ].map((tab) => `
            <button type="button" class="suite-snippet-tab ${tab.id === activeMcpClient ? 'active' : ''}" data-mcp-client="${tab.id}">${esc(tab.label)}</button>
          `).join('');

          mcpSnippetHtml = `
            <div class="suite-snippet-box">
              <div class="suite-snippet-tabs">${tabs}</div>
              <div class="suite-snippet-header">
                <span>${esc(snippet.title)}</span>
                <button type="button" class="blora-button blora-button--ghost suite-copy-btn" data-suite-copy-snippet="1">复制配置</button>
              </div>
              <pre class="suite-snippet-pre"><code>${esc(snippet.code)}</code></pre>
            </div>
          `;
        }

        const linksHtml = suite.links.length ? `
          <div class="suite-links">
            ${suite.links.map((l) => `<a class="suite-link" href="${esc(l.href)}" ${l.external ? 'target="_blank" rel="noopener noreferrer"' : ''}>${esc(l.label)} ↗</a>`).join('')}
          </div>
        ` : '';

        return `
          <article class="suite-card" data-suite-id="${esc(suite.id)}">
            <div class="suite-card-head">
              <div class="suite-card-title-wrap">
                <span class="suite-badge suite-badge--${esc(suite.tone)}">${esc(suite.badge)}</span>
                <h3 class="suite-card-title">${esc(suite.name)}</h3>
              </div>
            </div>
            <p class="suite-card-desc">${esc(suite.subtitle)}</p>
            <ul class="suite-highlights">
              ${suite.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}
            </ul>
            <div class="suite-commands">${commandsHtml}</div>
            ${mcpSnippetHtml}
            ${linksHtml}
          </article>
        `;
      }).join('');

      // Bind copy buttons & snippet tabs cleanly without inline JS encoding issues
      const mapById = new Map(catalog.map((s) => [s.id, s]));
      container.querySelectorAll('[data-suite-copy]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const [id, idx] = String(btn.dataset.suiteCopy || '').split(':');
          const item = mapById.get(id);
          const cmd = item?.commands?.[Number(idx)];
          if (cmd) this.copySuiteValue(cmd.value, btn);
        });
      });

      container.querySelectorAll('[data-mcp-client]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.selectSuiteMcpClient(btn.dataset.mcpClient);
        });
      });

      const copySnippetBtn = container.querySelector('[data-suite-copy-snippet]');
      if (copySnippetBtn) {
        copySnippetBtn.addEventListener('click', () => {
          const snippet = getMcpSnippet(activeMcpClient, mcpUrl);
          this.copySuiteValue(snippet.code, copySnippetBtn);
        });
      }
    },
  });
})(window.CONSOLE_PARTS = window.CONSOLE_PARTS || {});
