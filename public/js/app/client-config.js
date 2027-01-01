// public/js/app/client-config.js — 14 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async generateClaudeConfig(keyId) {
      this.closeModals();
      this._configKey = { id: keyId };
      const modal = document.getElementById('configToolSelectModal');
      this._ensureConfigWizardBound(modal);
      this.filterConfigTools('');
      this._goConfigWizardPage('list', { immediate: true });
      this.showModal('configToolSelectModal');
      this._repairBrokenToolIcons(modal);
      if (window.innerWidth > 640) {
        requestAnimationFrame(() => document.getElementById('configToolSearch')?.focus());
      }
    },

    _ensureConfigWizardBound(modal) {
      if (!modal || modal._configWizardBound) return;
      modal._configWizardBound = true;
      modal.addEventListener('blora-before-close', () => {
        this._configRequestId = (this._configRequestId || 0) + 1;
        this._desktopClientConfig = null;
      });
      modal.addEventListener('blora-close', () => {
        if (modal.hasAttribute('open')) return;
        this._desktopClientConfig = null;
        this._configOutput = null;
        this._configOutputMode = '';
        this._bloraConnect = null;
        if (this._bloraLaunchTimer) { clearTimeout(this._bloraLaunchTimer); this._bloraLaunchTimer = null; }
        this._ccSwitchDeepLink = '';
        document.getElementById('configOutputContent').value = '';
        document.getElementById('configShellContent').value = '';
        this._bloraConnect = null;
        if (this._bloraLaunchTimer) { clearTimeout(this._bloraLaunchTimer); this._bloraLaunchTimer = null; }
        const linkEl = document.getElementById('ccSwitchResultLink');
        if (linkEl) linkEl.value = '';
        this._goConfigWizardPage('list', { immediate: true });
      });
      window.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || !modal.hasAttribute('open')) return;
        event.preventDefault();
        event.stopPropagation();
        if (modal.getAttribute('data-cfg-page') === 'list') modal.close('escape');
        else this._goConfigWizardBack();
      }, true);
    },

    _goConfigWizardPage(page, { title, direction = 'next', immediate = false } = {}) {
      const modal = document.getElementById('configToolSelectModal');
      if (!modal) return;
      const pages = ['list', 'output', 'blora', 'ccswitch', 'ccswitch-result'];
      if (!pages.includes(page)) page = 'list';

      const prevPanel = modal.querySelector('[data-cfg-page-panel]:not([hidden])');
      const nextPanel = modal.querySelector(`[data-cfg-page-panel="${page}"]`);
      const samePage = modal.getAttribute('data-cfg-page') === page && prevPanel === nextPanel;

      if (title) {
        const titleEl = document.getElementById('configToolSelectTitle');
        if (titleEl) {
          titleEl.removeAttribute('data-i18n');
          titleEl.textContent = title;
        }
      } else if (page === 'list' || page === 'ccswitch' || page === 'ccswitch-result') {
        const titles = {
          list: t('生成配置'),
          ccswitch: t('CC Switch 一键导入'),
          'ccswitch-result': t('CC Switch 导入链接'),
        };
        const titleEl = document.getElementById('configToolSelectTitle');
        if (titleEl) {
          titleEl.textContent = titles[page];
          if (page === 'list') titleEl.setAttribute('data-i18n', '生成配置');
        }
      }

      modal.setAttribute('data-cfg-page', page);
      modal.querySelectorAll('[data-cfg-footer-page]').forEach((el) => {
        el.hidden = el.getAttribute('data-cfg-footer-page') !== page;
      });

      if (samePage || prevPanel === nextPanel || !nextPanel) {
        modal.querySelectorAll('[data-cfg-page-panel]').forEach((el) => { el.hidden = el !== nextPanel; });
        return;
      }

      const wizard = document.getElementById('configWizard');
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const animate = !immediate && !reduceMotion && wizard && modal.hasAttribute('open');
      const oldHeight = animate ? wizard.offsetHeight : 0;

      prevPanel.hidden = true;
      nextPanel.hidden = false;
      this._configRequestId = direction === 'back' ? (this._configRequestId || 0) + 1 : this._configRequestId;

      if (!animate) return;

      const newHeight = wizard.offsetHeight;
      wizard.style.overflow = 'hidden';
      const anim = wizard.animate(
        [{ height: `${oldHeight}px` }, { height: `${newHeight}px` }],
        { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      );
      const clearOverflow = () => { wizard.style.overflow = ''; };
      anim.addEventListener('finish', clearOverflow, { once: true });
      anim.addEventListener('cancel', clearOverflow, { once: true });

      const offset = direction === 'back' ? -28 : 28;
      nextPanel.animate(
        [
          { opacity: 0, transform: `translateX(${offset}px)` },
          { opacity: 1, transform: 'translateX(0)' },
        ],
        { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      );
    },

    _goConfigWizardBack() {
      const page = document.getElementById('configToolSelectModal')?.getAttribute('data-cfg-page');
      if (page === 'ccswitch-result') this.showCcSwitchSubmenu({ direction: 'back' });
      else if (page === 'output' || page === 'ccswitch' || page === 'blora') this.backToConfigToolSelect();
    },

    _handleToolIconError(img) {
      if (!img || img.dataset.fallbackApplied === 'true') return;
      img.dataset.fallbackApplied = 'true';
      const label = img.closest('.config-tool-option')?.querySelector('.config-tool-option-label')?.textContent?.trim() || img.alt || '?';
      const words = label.replace(/\(.*?\)/g, '').trim().split(/\s+/).filter(Boolean);
      const monogram = words.length >= 2 ? (words[0][0] + words[1][0]).toUpperCase() : label.slice(0, 2).toUpperCase();
      const toneMap = {
        CL: 'amber', CO: 'emerald', OP: 'blue', GE: 'blue', QW: 'indigo',
        GR: 'slate', DE: 'indigo', HE: 'amber', OC: 'emerald', CC: 'emerald',
      };
      const tone = toneMap[monogram] || 'slate';
      const badge = document.createElement('span');
      badge.className = `config-tool-option-badge config-tool-option-badge--${tone}`;
      badge.setAttribute('aria-hidden', 'true');
      badge.textContent = monogram;
      img.replaceWith(badge);
    },

    _repairBrokenToolIcons(root) {
      if (!root) return;
      root.querySelectorAll('img.config-tool-option-icon').forEach((img) => {
        if (!img.dataset.iconErrBound) {
          img.dataset.iconErrBound = 'true';
          img.addEventListener('error', () => this._handleToolIconError(img), { once: true });
        }
        if (img.complete && img.naturalWidth === 0) {
          this._handleToolIconError(img);
        }
      });
    },

    _onConfigSearchKeydown(event) {
      if (event.key === 'Escape' && event.target?.value) {
        event.stopPropagation();
        this.filterConfigTools('');
      }
    },

    filterConfigTools(query) {
      const modal = document.getElementById('configToolSelectModal');
      if (!modal) return;
      const input = document.getElementById('configToolSearch');
      const clearBtn = document.getElementById('configToolSearchClear');
      const emptyEl = document.getElementById('configToolSearchEmpty');
      const countEl = document.getElementById('configToolCount');
      const raw = String(query ?? '');
      if (input && input.value !== raw) input.value = raw;
      const q = raw.trim().toLowerCase();
      if (clearBtn) clearBtn.hidden = !q;

      let totalAll = 0;
      let totalVisible = 0;
      modal.querySelectorAll('[data-cfg-group]').forEach((group) => {
        let groupVisible = 0;
        group.querySelectorAll('.config-tool-option').forEach((btn) => {
          totalAll += 1;
          const text = (btn.textContent || '').toLowerCase();
          const keywords = (btn.getAttribute('data-keywords') || '').toLowerCase();
          const matched = !q || text.includes(q) || keywords.includes(q);
          btn.hidden = !matched;
          if (matched) groupVisible += 1;
        });
        group.hidden = groupVisible === 0;
        totalVisible += groupVisible;
      });
      if (emptyEl) emptyEl.hidden = totalVisible > 0;
      if (countEl) {
        countEl.textContent = q ? `${totalVisible} / ${totalAll}` : `${totalAll}`;
      }
    },

    backToConfigToolSelect() {
      const modal = document.getElementById('configToolSelectModal');
      if (!modal) return;
      this._ensureConfigWizardBound(modal);
      this.showModal('configToolSelectModal');
      this._goConfigWizardPage('list', { direction: 'back' });
      this._repairBrokenToolIcons(modal);
      if (window.innerWidth > 640) {
        requestAnimationFrame(() => document.getElementById('configToolSearch')?.focus());
      }
    },

    async generateToolConfig(tool) {
      const keyId = this._configKey?.id;
      if (!keyId) return;
      const modal = document.getElementById('configToolSelectModal');
      this._ensureConfigWizardBound(modal);
      if (tool === 'blora_agent') {
        const bloraRequest = this._configRequestId = (this._configRequestId || 0) + 1;
        try {
          const res = await fetch(`/api/user/api-keys/${keyId}/config`);
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            alert(err.error || t('生成配置失败'));
            return;
          }
          const data = await res.json();
          if (bloraRequest !== this._configRequestId) return;
          let serverOrigin = window.location.origin;
          try { serverOrigin = new URL(data?.env?.ANTHROPIC_BASE_URL || serverOrigin).origin; } catch { /* 保留当前源站 */ }
          this._bloraConnect = {
            serverOrigin,
            deepLink: `blora://connect?server=${encodeURIComponent(serverOrigin)}`,
            cliCommand: `blora connect login --server ${serverOrigin}`,
          };
          document.getElementById('bloraDesktopServer').textContent = serverOrigin;
          document.querySelectorAll('[data-blora-server]').forEach((el) => { el.textContent = serverOrigin; });
          document.getElementById('bloraDesktopCliCmd').textContent = this._bloraConnect.cliCommand;
          document.getElementById('bloraDesktopStatus').textContent = '';
          document.getElementById('bloraDesktopFallback').open = false;
          this._bindBloraConnectMode();
          this._goConfigWizardPage('blora', { title: t('Blora Agent 连接') });
          this._setBloraConnectMode('desktop');
          this.showModal('configToolSelectModal');
          requestAnimationFrame(() => this._syncBloraSegmentedIndicator());
        } catch (e) {
          if (bloraRequest === this._configRequestId) alert(t('生成配置失败'));
        }
        return;
      }
      const configRequest = this._configRequestId = (this._configRequestId || 0) + 1;

      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/config`);
        if (!res.ok) {
          const err = await res.json();
          alert(err.error || t('生成配置失败'));
          return;
        }
        const data = await res.json();
        if (configRequest !== this._configRequestId) return;
        const baseUrl = data.env.ANTHROPIC_BASE_URL;
        const apiKey = data.env.ANTHROPIC_AUTH_TOKEN;
        const model = window.CrewRouterClientConfig.defaultModelFor
          ? window.CrewRouterClientConfig.defaultModelFor(tool)
          : 'claude-fable-5';

        const generated = window.CrewRouterClientConfig.generateShellCommand
          ? window.CrewRouterClientConfig.generateShellCommand(tool, { baseUrl, apiKey, model, claudeConfig: data })
          : Object.assign({}, window.CrewRouterClientConfig.generate(tool, { baseUrl, apiKey, model, claudeConfig: data }), { shell: '' });
        const bridge = window.crewrouterDesktop;
        let target = null;
        if (generated.supported && bridge?.getClientConfigTarget && bridge?.writeClientConfig) {
          try { target = await bridge.getClientConfigTarget(tool); } catch { /* 旧版或受限 Desktop 保留手动配置。 */ }
        }
        const desktop = !!target?.supported;
        const hasShell = !!(generated.supported && generated.shell);
        this._desktopClientConfig = desktop ? { tool, baseUrl, apiKey, model } : null;
        this._configOutput = { content: generated.content || '', shell: generated.shell || '', hasShell, path: generated.path || '' };
        const outputTitle = desktop ? t('写入') + ' ' + generated.title + '？' : generated.title;
        const configOutputDesc = document.getElementById('configOutputDesc');
        configOutputDesc.textContent = tool === 'claude_desktop'
          ? t('Claude Desktop 将使用 CrewRouter 原生 gateway profile。完成写入后请完全退出并重新打开 Claude Desktop。')
          : tool === 'unify_chat_provider'
            ? t('在 VS Code 命令面板运行 Unify Chat Provider: Import Config From Other Applications，选择 Import From Config Content 并粘贴此 JSON。配置包含 API Key，请妥善保管。')
          : !generated.supported && generated.reason
            ? t(generated.reason)
            : tool === 'agy'
              ? t('合并配置到') + ' ' + generated.path + '。' + t('agy 只从进程环境读取密钥；请使用终端命令启动，或通过 CC Switch 导入。')
              : t('合并配置到') + ' ' + generated.path + '。' + t('保存后重启客户端。配置内容包含密钥，请妥善保管。');
        document.getElementById('configOutputContent').value = generated.content || '';
        document.getElementById('configShellContent').value = generated.shell || '';
        document.getElementById('desktopConfigWrite').hidden = !desktop;
        document.getElementById('desktopConfigWriteIntro').textContent = tool === 'claude_desktop'
          ? t('将直接写入 Claude Desktop 第三方模型配置，不经过 CC Switch。')
          : t('将配置写入当前电脑，保留其他设置并自动备份已有文件。');
        document.getElementById('desktopConfigPath').textContent = target?.path || '';
        document.getElementById('desktopConfigNotice').textContent = desktop
          ? tool === 'claude_desktop'
            ? t('将创建 Claude-3p 配置并应用 CrewRouter profile；现有其他 profile 保留。')
            : t('将更新 CrewRouter 连接和默认模型；不会修改工具权限。写入前将在系统对话框中确认。')
          : '';
        document.getElementById('configShellHint').textContent = tool === 'claude_desktop'
          ? t('Claude Desktop 命令含当前 API Key，请仅在自己的电脑运行且不要分享。')
          : t('将覆盖目标配置文件。请在 Bash 终端粘贴执行；命令含密钥，请勿分享。');
        document.getElementById('desktopConfigProjectOption').hidden = !desktop || tool !== 'opencode';
        document.getElementById('desktopConfigProject').checked = false;
        document.getElementById('configManualDetails').hidden = false;
        document.getElementById('configManualDetails').open = !desktop;
        document.getElementById('configManualSummary').hidden = !desktop;
        document.getElementById('configManualCopy').hidden = !desktop;
        document.getElementById('configCopyButton').hidden = desktop;
        document.getElementById('desktopConfigWriteButton').hidden = !desktop;
        document.getElementById('desktopConfigWriteButton').disabled = false;
        document.getElementById('desktopConfigStatus').textContent = '';
        document.getElementById('configOutputModeWrap').hidden = !hasShell;
        this._setConfigOutputMode('content');
        this._bindConfigOutputMode();
        this.showModal('configToolSelectModal');
        this._goConfigWizardPage('output', { title: outputTitle });
        if (hasShell) requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
      } catch (e) {
        if (configRequest === this._configRequestId) alert(t('生成配置失败'));
      }
    },

    _bindConfigOutputMode() {
      const seg = document.getElementById('configOutputMode');
      if (!seg || seg._configOutputModeBound) return;
      seg._configOutputModeBound = true;
      seg.addEventListener('blora-change', (e) => {
        const value = e.detail?.value || seg.value;
        if (value) this._setConfigOutputMode(value);
      });
    },

    _setConfigOutputMode(mode) {
      const next = mode === 'shell' && this._configOutput?.hasShell ? 'shell' : 'content';
      if (this._configOutputMode === next && document.getElementById('configOutputContent')?.hidden === (next !== 'content')) {
        return;
      }
      this._configOutputMode = next;
      const seg = document.getElementById('configOutputMode');
      if (seg && seg.value !== next) {
        seg.querySelector(`.blora-segmented__item[data-value="${next}"]`)?.click();
      }
      const content = document.getElementById('configOutputContent');
      const shell = document.getElementById('configShellContent');
      const hint = document.getElementById('configShellHint');
      if (content) content.hidden = next !== 'content';
      if (shell) shell.hidden = next !== 'shell';
      if (hint) hint.hidden = next !== 'shell';
      const metaBar = document.getElementById('configOutputMetaBar');
      const targetPill = document.getElementById('configOutputTargetPill');
      const formatPill = document.getElementById('configOutputFormatPill');
      const activeText = next === 'shell' ? (this._configOutput?.shell || '') : (this._configOutput?.content || '');
      const targetPath = this._configOutput?.path || '';
      if (metaBar && targetPill && formatPill) {
        const lines = activeText ? activeText.split('\n').length : 0;
        const extMatch = targetPath.match(/\.([a-z0-9]+)$/i);
        const fmt = next === 'shell' ? 'Bash' : (extMatch ? extMatch[1].toUpperCase() : 'CONFIG');
        targetPill.textContent = targetPath || (next === 'shell' ? 'bash' : 'config');
        formatPill.textContent = `${fmt} · ${lines}${t('行')}`;
        metaBar.hidden = !activeText;
      }
      const label = next === 'shell' ? t('复制终端命令') : t('复制配置');
      for (const id of ['configCopyButton', 'configManualCopy']) {
        const btn = document.getElementById(id);
        if (!btn) continue;
        const span = btn.querySelector('span') || btn;
        span.textContent = label;
      }
    },

    _bindBloraConnectMode() {
      const seg = document.getElementById('bloraConnectMode');
      if (!seg || seg._bloraConnectModeBound) return;
      seg._bloraConnectModeBound = true;
      seg.addEventListener('blora-change', (e) => {
        const value = e.detail?.value || seg.value;
        if (value) this._setBloraConnectMode(value);
      });
    },

    _setBloraConnectMode(mode) {
      const next = ['desktop', 'tui', 'web'].includes(mode) ? mode : 'desktop';
      const panes = { desktop: 'bloraPaneDesktop', tui: 'bloraPaneTui', web: 'bloraPaneWeb' };
      for (const [key, id] of Object.entries(panes)) {
        const pane = document.getElementById(id);
        if (pane) pane.hidden = key !== next;
      }
      const seg = document.getElementById('bloraConnectMode');
      if (seg && seg.value !== next) seg.value = next;
      requestAnimationFrame(() => this._syncBloraSegmentedIndicator());
    },

    _syncBloraSegmentedIndicator(attempt = 0) {
      const modal = document.getElementById('configToolSelectModal');
      if (!modal?.hasAttribute('open')) return;
      const track = document.querySelector('#bloraConnectMode > .blora-segmented');
      const active = track?.querySelector('.blora-segmented__item[data-active]');
      if (!track || !active || !track.offsetWidth) return;
      // 弹窗打开/重挂载期间有 scale 过渡，等布局宽度与渲染宽度一致后再写指示器。
      if (Math.abs(active.getBoundingClientRect().width - active.offsetWidth) > 1 && attempt < 90) {
        requestAnimationFrame(() => this._syncBloraSegmentedIndicator(attempt + 1));
        return;
      }
      const indicator = track.querySelector(':scope > .blora-segmented__indicator');
      if (indicator) {
        indicator.style.left = `${active.offsetLeft}px`;
        indicator.style.width = `${active.offsetWidth}px`;
      }
      if (window.CrewRouterLiquid?.updateIndicators) window.CrewRouterLiquid.updateIndicators(track);
      else window.CrewRouterLiquid?.requestScan?.(modal);
    },

    launchBloraDesktopConnect() {
      const config = this._bloraConnect;
      if (!config?.deepLink) return;
      const status = document.getElementById('bloraDesktopStatus');
      if (status) status.textContent = t('正在调起 Blora Agent Desktop，请在弹出的系统确认框中允许打开…');
      this.showToast(t('正在调起 Blora Agent Desktop...'), 'info');
      window.location.href = config.deepLink;
      if (this._bloraLaunchTimer) clearTimeout(this._bloraLaunchTimer);
      this._bloraLaunchTimer = setTimeout(() => {
        this._bloraLaunchTimer = null;
        const modal = document.getElementById('configToolSelectModal');
        if (!modal?.hasAttribute('open') || this._bloraConnect !== config) return;
        if (status) status.textContent = t('若系统未弹出打开 Blora Agent 的确认框，请确认本机已安装支持 blora:// 的 Blora Agent Desktop，或展开下方手动方式连接。');
      }, 1600);
    },

    copyBloraConnectCommand(kind, buttonEl) {
      const text = kind === 'cli' ? (this._bloraConnect?.cliCommand || '') : '/connect';
      if (!text) return;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };
      const btn = buttonEl || (typeof event !== 'undefined' ? event?.target?.closest?.('button') : null);
      doCopy().then((ok) => {
        if (ok && btn) {
          const span = btn.querySelector('span') || btn;
          span.textContent = t('已复制 ✓');
          setTimeout(() => { span.textContent = t('复制'); }, 2000);
        } else if (ok) {
          this.showToast(t('已复制到剪贴板'), 'success');
        }
      }).catch(() => {});
    },

    async writeDesktopClientConfig() {
      const config = this._desktopClientConfig;
      const button = document.getElementById('desktopConfigWriteButton');
      if (!config || this._desktopConfigBusy) return;
      this._desktopConfigBusy = true;
      button.disabled = true;
      const status = document.getElementById('desktopConfigStatus');
      status.textContent = t('请在系统对话框中确认写入。');
      try {
        const result = await window.crewrouterDesktop.writeClientConfig({ ...config, ...(config.tool === 'opencode' ? { project: document.getElementById('desktopConfigProject').checked } : {}) });
        if (this._desktopClientConfig !== config) return;
        status.textContent = result.canceled ? t('已取消写入，原配置保持不变。')
          : t('配置已写入：') + result.path + (result.backupPath ? '\n' + t('原配置备份：') + result.backupPath : '');
      } catch {
        if (this._desktopClientConfig === config) status.textContent = t('写入失败。请检查文件权限及配置格式，或使用下方手动配置。');
      } finally {
        this._desktopConfigBusy = false;
        button.disabled = false;
      }
    },

    showCcSwitchSubmenu(opts = {}) {
      const modal = document.getElementById('configToolSelectModal');
      this._ensureConfigWizardBound(modal);
      this.showModal('configToolSelectModal');
      this._repairBrokenToolIcons(modal);
      this._goConfigWizardPage('ccswitch', { direction: opts.direction || 'next' });
    },

    async generateCcSwitchLink(app) {
      const keyId = this._configKey?.id;
      if (!keyId) return;
      const wizardModal = document.getElementById('configToolSelectModal');
      this._ensureConfigWizardBound(wizardModal);

      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/config`);
        if (!res.ok) { alert(t('获取配置失败')); return; }
        const data = await res.json();
        const baseUrl = data.env.ANTHROPIC_BASE_URL;
        const apiKey = data.env.ANTHROPIC_AUTH_TOKEN;
        const name = 'CrewRouter';
        const model = window.CrewRouterClientConfig.defaultModelFor
          ? window.CrewRouterClientConfig.defaultModelFor(app === 'gemini' ? 'gemini_cli' : app)
          : 'claude-fable-5';

        const config = window.CrewRouterClientConfig.ccSwitchConfig
          ? window.CrewRouterClientConfig.ccSwitchConfig(app, { baseUrl, apiKey, model })
          : null;
        if (!config) throw new Error(t('客户端配置生成器版本过旧，请刷新页面'));

        const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(config))));
        let deepLink = `ccswitch://v1/import?resource=provider&app=${app}&name=${encodeURIComponent(name)}&configFormat=json&config=${encoded}`;
        if (['gemini', 'agy', 'claude-desktop', 'pi', 'kimi'].includes(app)) {
          const trimmed = String(baseUrl).replace(/\/+$/, '');
          const endpoint = ['pi', 'kimi'].includes(app) && !/\/v1$/.test(trimmed) ? trimmed + '/v1' : trimmed;
          deepLink += `&endpoint=${encodeURIComponent(endpoint)}&apiKey=${encodeURIComponent(apiKey)}`;
          if (['gemini', 'claude-desktop', 'pi', 'kimi'].includes(app)) deepLink += `&model=${encodeURIComponent(model)}`;
        }

        // 直接跳转并展示可复制的兜底结果（留在同一向导弹窗内）
        window.location.href = deepLink;
        this.showToast(t('正在调起 CC Switch...'), 'info');
        if (typeof document !== 'undefined') {
          const appLabels = {
            claude: 'Claude Code',
            codex: 'Codex',
            gemini: 'Gemini CLI',
            agy: 'Antigravity CLI (agy)',
            'claude-desktop': 'Claude Desktop',
            pi: 'Pi',
            kimi: 'Kimi Code',
          };
          this._ccSwitchDeepLink = deepLink;
          const chipEl = document.getElementById('ccSwitchResultAppChip');
          const descEl = document.getElementById('ccSwitchResultDesc');
          const linkEl = document.getElementById('ccSwitchResultLink');
          const copyBtnSpan = document.querySelector('#ccSwitchCopyBtn span');
          const appName = appLabels[app] || app;
          if (chipEl) chipEl.textContent = appName;
          if (descEl) descEl.textContent = t('已尝试调起 CC Switch 导入配置。若未自动打开，可点击下方按钮重试或复制链接。');
          if (linkEl) linkEl.value = deepLink;
          if (copyBtnSpan) copyBtnSpan.textContent = t('复制链接');
          this._goConfigWizardPage('ccswitch-result', { title: t('CC Switch 导入链接') });
        }
      } catch (e) {
        alert(t('生成链接失败: ') + e.message);
      }
    },

    openCcSwitchLink() {
      const deepLink = this._ccSwitchDeepLink || document.getElementById('ccSwitchResultLink')?.value;
      if (!deepLink) return;
      window.location.href = deepLink;
      this.showToast(t('正在调起 CC Switch...'), 'info');
    },

    copyCcSwitchLink() {
      const linkEl = document.getElementById('ccSwitchResultLink');
      const text = linkEl?.value || '';
      if (!text) return;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          return true;
        }
        linkEl.select();
        return document.execCommand('copy');
      };
      const btn = document.getElementById('ccSwitchCopyBtn');
      const restoreLabel = t('复制链接');
      doCopy().then((ok) => {
        if (ok && btn) {
          const span = btn.querySelector('span') || btn;
          span.textContent = t('已复制 ✓');
          setTimeout(() => { span.textContent = restoreLabel; }, 2000);
        }
        if (ok) this.showToast(t('已复制到剪贴板'), 'success');
      }).catch(() => {});
    },

    copyConfigOutput(modeOverride) {
      const mode = modeOverride === 'shell' || (this._configOutputMode === 'shell' && this._configOutput?.hasShell) ? 'shell' : 'content';
      const text = mode === 'shell'
        ? (this._configOutput?.shell || document.getElementById('configShellContent')?.value || '')
        : (this._configOutput?.content || document.getElementById('configOutputContent')?.value || '');
      if (!text) return;

      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };

      const btn = (typeof event !== 'undefined' && event?.target)
        ? event.target.closest('button') || event.target
        : document.getElementById('configCopyButton');
      const restoreLabel = mode === 'shell' ? t('复制终端命令') : t('复制配置');
      doCopy().then(ok => {
        if (ok && btn) {
          const span = btn.querySelector('span') || btn;
          span.textContent = t('已复制 ✓');
          setTimeout(() => { span.textContent = restoreLabel; }, 2000);
        } else if (ok) {
          this.showToast(t('已复制到剪贴板'), 'success');
        }
      }).catch(() => {});
    },

    async generateUsageScript(keyId) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/config`);
        if (!res.ok) {
          const err = await res.json();
          alert(err.error || t('生成脚本失败'));
          return;
        }
        const config = await res.json();
        this._ccsBaseUrl = config.env.ANTHROPIC_BASE_URL;
        this._ccsApiKey = config.env.ANTHROPIC_AUTH_TOKEN;

        // 重置选项
        document.getElementById('ccsShowBalance').checked = true;
        document.getElementById('ccsShowGroupRules').checked = true;
        document.getElementById('ccsShowTotalUsage').checked = true;
        document.getElementById('ccsShowUsername').checked = true;
        this._setCcsStyle('compact');

        this.rebuildUsageScript();
        this.showModal('usageScriptModal');
        // 分段控件在隐藏弹窗里量不到宽度，打开后触发一次重算指示条位置
        requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
      } catch (e) {
        alert(t('生成脚本失败: ') + e.message);
      }
    },

    _setCcsStyle(style) {
      this._ccsStyle = style;
      const seg = document.getElementById('ccsStyleSegment');
      if (seg && seg.value !== style) seg.querySelector(`.blora-segmented__item[data-value="${style}"]`)?.click();
      const barOptions = document.getElementById('ccsBarOptions');
      if (barOptions) barOptions.hidden = style !== 'bar';
      this.rebuildUsageScript();
    },

    rebuildUsageScript() {
      if (!this._ccsBaseUrl || !this._ccsApiKey) return;

      const showBalance = document.getElementById('ccsShowBalance').checked;
      const showGroupRules = document.getElementById('ccsShowGroupRules').checked;
      const showTotalUsage = document.getElementById('ccsShowTotalUsage').checked;
      const showUsername = document.getElementById('ccsShowUsername').checked;
      const isBarStyle = (this._ccsStyle || 'compact') === 'bar';
      const barLen = parseInt(document.getElementById('ccsBarLength')?.value) || 12;

      const baseUrl = this._ccsBaseUrl;
      const apiKey = this._ccsApiKey;

      // 构建 extractor 函数体
      let extractorLines = [];
      extractorLines.push('    if (response.error) {');
      extractorLines.push('      return { isValid: false, invalidMessage: response.error };');
      extractorLines.push('    }');
      extractorLines.push('');
      extractorLines.push('    var result = {');
      extractorLines.push('      isValid: true,');
      if (showUsername) {
        extractorLines.push('      planName: response.username || "CrewRouter",');
      } else {
        extractorLines.push('      planName: "CrewRouter",');
      }
      extractorLines.push('      unit: "balance"');
      extractorLines.push('    };');
      extractorLines.push('');
      extractorLines.push('    var parts = [];');

      // 用户组额度规则
      if (showGroupRules) {
        extractorLines.push('');
        extractorLines.push(t('    // 用户组额度规则'));
        extractorLines.push('    if (response.group && response.group.rules && response.group.rules.length > 0) {');
        extractorLines.push('      var primary = response.group.rules[0];');
        extractorLines.push('      result.total = primary.limit;');
        extractorLines.push('      result.used = primary.used;');
        extractorLines.push('      result.remaining = primary.remaining;');
        extractorLines.push('      for (var i = 1; i < response.group.rules.length; i++) {');
        extractorLines.push('        var rule = response.group.rules[i];');
        extractorLines.push('        var t = rule.type === "requests" ? "R" : "T";');
        if (isBarStyle) {
          extractorLines.push('        var pct = rule.limit > 0 ? Math.round(rule.used / rule.limit * 100) : 0;');
          extractorLines.push('        var filled = Math.round(pct / 100 * ' + barLen + ');');
          extractorLines.push('        var bar = "";');
          extractorLines.push('        for (var j = 0; j < ' + barLen + '; j++) {');
          extractorLines.push('          bar += j < filled ? "█" : "░";');
          extractorLines.push('        }');
          extractorLines.push('        parts.push(t + " " + bar + " " + rule.remaining.toLocaleString() + "/" + rule.limit.toLocaleString());');
        } else {
          extractorLines.push('        parts.push(t + " " + rule.remaining.toLocaleString() + "/" + rule.limit.toLocaleString());');
        }
        extractorLines.push('      }');
        extractorLines.push('    }');
      }

      // 总用量统计
      if (showTotalUsage) {
        extractorLines.push('');
        extractorLines.push(t('    // 总用量统计'));
        extractorLines.push('    if (response.total_requests !== undefined) {');
        extractorLines.push('      parts.push("Req " + response.total_requests.toLocaleString() + " Tok " + response.total_tokens.toLocaleString());');
        extractorLines.push('    }');
      }

      // 余额
      if (showBalance) {
        extractorLines.push('');
        extractorLines.push(t('    // 余额'));
        extractorLines.push('    if (response.balance !== undefined) {');
        extractorLines.push('      parts.push("$" + response.balance.toFixed(2));');
        extractorLines.push('    }');
      }

      extractorLines.push('');
      extractorLines.push('    if (parts.length > 0) result.extra = parts.join(" | ");');
      extractorLines.push('    return result;');

      const extractorBody = extractorLines.join('\n');

      const script = `// cc-switch 用量查询脚本
  // 将此内容粘贴到 cc-switch 的「自定义查询脚本」中即可
  ({
    request: {
      url: "${baseUrl}/api/user/usage",
      method: "POST",
      headers: {
        "Authorization": "Bearer ${apiKey}",
        "User-Agent": "cc-switch/1.0"
      }
    },
    extractor: function(response) {
  ${extractorBody}
    }
  })`;

      const ta = document.getElementById('usageScriptOutput');
      ta.value = script;
      // 更新行数显示
      const lineCount = script.split('\n').length;
      document.getElementById('ccsLineCount').textContent = `${lineCount}${t('行')}`;

      // 生成预览
      this._renderCcsPreview(showUsername, showGroupRules, showTotalUsage, showBalance, isBarStyle, barLen);
    },

    _renderCcsPreview(showUsername, showGroupRules, showTotalUsage, showBalance, isBarStyle, barLen) {
      const previewEl = document.getElementById('ccsPreview');
      if (!previewEl) return;

      // 模拟数据
      const mockRules = [
        { type: 'requests', limit: 9000, used: 0, remaining: 9000, window: t('1天') },
        { type: 'tokens', limit: 5000000, used: 1870000, remaining: 3130000, window: t('1天') }
      ];

      const parts = [];

      // extra：从第 2 个规则开始（第 1 个已由主显示展示）
      if (showGroupRules) {
        for (let i = 1; i < mockRules.length; i++) {
          const rule = mockRules[i];
          const t = rule.type === 'requests' ? 'R' : 'T';
          if (isBarStyle) {
            const pct = rule.limit > 0 ? Math.round(rule.used / rule.limit * 100) : 0;
            const filled = Math.round(pct / 100 * barLen);
            let bar = '';
            for (let j = 0; j < barLen; j++) {
              bar += j < filled ? '█' : '░';
            }
            parts.push(`${t} ${bar} ${rule.remaining.toLocaleString()}/${rule.limit.toLocaleString()}`);
          } else {
            parts.push(`${t} ${rule.remaining.toLocaleString()}/${rule.limit.toLocaleString()}`);
          }
        }
      }

      if (showTotalUsage) {
        parts.push('Req 12,847 Tok 8,234,561');
      }

      if (showBalance) {
        parts.push('$18.55');
      }

      // cc-switch 实际显示格式
      const previewLines = [];

      // 主规则（第一个）通过 total/used/remaining 展示
      if (showGroupRules) {
        const primary = mockRules[0];
        previewLines.push(t('已使用：'));
        previewLines.push(primary.used.toFixed(2));
        previewLines.push(t('剩余：'));
        previewLines.push(primary.remaining.toFixed(2));
      }

      previewLines.push('balance');

      // extra 单行
      if (parts.length > 0) {
        previewLines.push(parts.join(' | '));
      }

      previewEl.textContent = previewLines.join('\n');
    },

    copyUsageScript() {
      const text = document.getElementById('usageScriptOutput').value;
      if (!text) return;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };
      doCopy().then(ok => {
        if (ok) {
          const btn = event.target;
          const orig = btn.textContent;
          btn.textContent = t('已复制 ✓');
          setTimeout(() => { btn.textContent = orig; }, 2000);
        }
      }).catch(() => {});
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
