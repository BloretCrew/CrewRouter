// public/js/admin/script-ai.js — 8 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  const safeSeriesIconUrl = value => {
    const shared = window.ModelIcon?.safeIconUrl?.(value);
    if (shared) return shared;
    const raw = String(value ?? '').trim();
    if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
    if (raw.startsWith('/')) {
      if (raw.startsWith('//') || /[?#]/.test(raw)) return '';
      if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
      return raw.split('/').some(segment => segment === '.' || segment === '..') ? '' : raw;
    }
    if (!/^https?:\/\//i.test(raw)) return '';
    try {
      const url = new URL(raw);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : '';
    } catch (_) { return ''; }
  };
  const seriesIconHtml = (model, esc) => {
    if (!model || typeof model !== 'object') return '';
    if (window.ModelIcon?.modelIconHtml) {
      return window.ModelIcon.modelIconHtml(model, { className: 'script-ai-model-series-icon', escape: esc });
    }
    const resolvedUrl = safeSeriesIconUrl(model.series_icon_url)
      || safeSeriesIconUrl(model.icon_url)
      || '/icons/series/generic-model.svg';
    return resolvedUrl
      ? `<img class="script-ai-model-series-icon" src="${esc(resolvedUrl)}" alt="" onerror="window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()">`
      : '';
  };
  Object.assign(parts, {
    _getScriptAiModel() {
      try {
        const raw = localStorage.getItem(this._SCRIPT_AI_MODEL_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.id) {
          parsed.series_icon_url = safeSeriesIconUrl(parsed.series_icon_url);
          parsed.icon_url = safeSeriesIconUrl(parsed.icon_url);
          parsed.series_icon_url = window.ModelIcon?.resolveModelIconUrl(parsed)
            || parsed.series_icon_url
            || '/icons/series/generic-model.svg';
          return parsed;
        }
      } catch (e) { /* ignore */ }
      return null;
    },

    _setScriptAiModel(model) {
      if (!model || !model.id) {
        localStorage.removeItem(this._SCRIPT_AI_MODEL_STORAGE_KEY);
        this._scriptAiModel = null;
        return;
      }
      const value = {
        id: String(model.id),
        model_id: String(model.model_id || model.id),
        name: model.name || model.id,
        series: model.series || '',
        alias: model.alias || '',
        upstream_model_id: model.upstream_model_id || '',
        provider_name: model.provider_name || model.provider || '',
        provider_base_url: model.provider_base_url || model.base_url || '',
        icon_url: safeSeriesIconUrl(model.icon_url),
        series_icon_url: safeSeriesIconUrl(model.series_icon_url) || (window.ModelIcon?.resolveModelIconUrl(model) || '/icons/series/generic-model.svg')
      };
      localStorage.setItem(this._SCRIPT_AI_MODEL_STORAGE_KEY, JSON.stringify(value));
      this._scriptAiModel = value;
    },

    _formatScriptAiModelLabel(model) {
      if (!model || !model.id) return t('自动选择（按系统可用模型）');
      const icon = seriesIconHtml(model, escapeHtml);
      const name = escapeHtml(model.name || model.id);
      return model.provider_name
        ? `${renderProviderNameTag(model.provider_name)}<span class="script-ai-model-label-arrow">→</span>${icon}${name}`
        : `${icon}${name}`;
    },

    _updateScriptAiModelLabel() {
      const el = document.getElementById('scriptAiModelLabel');
      if (!el) return;
      setHTML(el, this._formatScriptAiModelLabel(this._scriptAiModel || this._getScriptAiModel()));
    },

    async _openScriptAiModelPicker(onSelect) {
      // 移除已有选择器
      document.getElementById('scriptAiModelPickerOverlay')?.remove();

      const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const selected = this._scriptAiModel || this._getScriptAiModel();

      const overlay = document.createElement('div');
      overlay.id = 'scriptAiModelPickerOverlay';
      overlay.className = 'script-ai-model-picker-overlay lg-scope';
      overlay.innerHTML = `
        <div role="dialog" class="script-ai-model-picker" aria-label="${t('选择 AI 辅助模型')}">
          <div class="script-ai-model-picker-head">
            <div>
              <div class="script-ai-model-picker-title">${t('选择 AI 辅助模型')}</div>
              <div class="script-ai-model-picker-desc">${t('仅用于密钥脚本的分析/修复')}</div>
            </div>
            <button type="button" id="scriptAiModelPickerClose" class="blora-button" data-variant="secondary" data-size="sm">${t('关闭')}</button>
          </div>
          <div class="script-ai-model-picker-search">
            <input type="search" id="scriptAiModelSearch" class="input" placeholder="${t('搜索模型名称 / ID / 供应商...')}" style="width:100%;">
          </div>
          <div id="scriptAiModelList" class="script-ai-model-picker-list">
            ${pageLoadingHtml(t('加载中...'), { size: 'md', compact: true })}
          </div>
          <div class="script-ai-model-picker-foot">
            <button type="button" class="blora-button" id="scriptAiModelClear" data-variant="secondary" data-size="sm">${t('使用自动选择')}</button>
            <span class="script-ai-model-picker-current">${t('当前：')}${this._formatScriptAiModelLabel(selected)}</span>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
      window.CrewRouterLiquid?.scan?.();

      const close = () => overlay.remove();
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
      document.getElementById('scriptAiModelPickerClose').onclick = close;
      document.getElementById('scriptAiModelClear').onclick = () => {
        this._setScriptAiModel(null);
        onSelect?.(null);
        close();
      };

      const listEl = document.getElementById('scriptAiModelList');
      const searchEl = document.getElementById('scriptAiModelSearch');
      let models = [];

      const render = (filter = '') => {
        const q = filter.trim().toLowerCase();
        const filtered = !q ? models : models.filter(m => {
          const hay = `${m.name || ''} ${m.id || ''} ${m.provider_name || ''} ${m.upstream_model_id || ''}`.toLowerCase();
          return hay.includes(q);
        });
        if (!filtered.length) {
          listEl.innerHTML = `<div style="padding:24px;text-align:center;color:var(--muted-foreground);font-size:13px;">${models.length ? t('无匹配模型') : t('暂无可用模型（需启用且供应商已配置 API Key）')}</div>`;
          return;
        }
        const selectedId = selected?.id ? String(selected.id) : '';
        listEl.innerHTML = filtered.map(m => {
          const isActive = selectedId && String(m.id) === selectedId;
          const title = escHtml(m.name || m.id);
          const sub = `${renderProviderNameTag(m.provider_name)}${m.upstream_model_id || m.id ? `<span class="script-ai-model-id">${escHtml(m.upstream_model_id || m.id)}</span>` : ''}`;
          const icon = seriesIconHtml(m, escHtml);
          return `
            <button type="button" class="script-ai-model-item" data-model-id="${escHtml(m.id)}"
              style="display:block;width:100%;text-align:left;padding:10px 12px;margin:4px 0;border-radius:10px;border:1px solid ${isActive ? 'var(--primary,var(--info))' : 'var(--border)'};background:${isActive ? 'rgba(59,130,246,0.08)' : 'transparent'};cursor:pointer;color:inherit;">
              <div class="script-ai-model-title"><span class="script-ai-model-name">${icon}${title}</span>${isActive ? ' <span style="color:var(--primary,var(--info));font-size:11px;">' + t('当前') + '</span>' : ''}</div>
              <div style="font-size:12px;color:var(--muted-foreground);margin-top:2px;">${sub}</div>
            </button>
          `;
        }).join('');

        listEl.querySelectorAll('.script-ai-model-item').forEach(btn => {
          btn.onclick = () => {
            const id = btn.getAttribute('data-model-id');
            const m = models.find(x => String(x.id) === String(id));
            if (!m) return;
            const value = {
              id: m.id,
              model_id: m.model_id || m.id,
              name: m.name || m.id,
              series: m.series || '',
              alias: m.alias || '',
              upstream_model_id: m.upstream_model_id || '',
              provider_name: m.provider_name || '',
              provider_base_url: m.provider_base_url || '',
              icon_url: safeSeriesIconUrl(m.icon_url),
              series_icon_url: safeSeriesIconUrl(m.series_icon_url) || (window.ModelIcon?.resolveModelIconUrl(m) || '/icons/series/generic-model.svg')
            };
            this._setScriptAiModel(value);
            onSelect?.(value);
            close();
          };
        });
      };

      searchEl.addEventListener('input', () => render(searchEl.value));

      try {
        const res = await fetch('/api/admin/models');
        if (!res.ok) throw new Error(t('加载模型列表失败'));
        const all = await res.json();
        // 仅展示已启用模型；供应商 Key 是否可用由后端 tryAiRequest 再校验
        models = (Array.isArray(all) ? all : [])
          .filter(m => m && m.enabled !== false)
          .map(m => ({
            id: m.id,
            model_id: m.model_id || m.id,
            name: m.name || m.alias || m.id,
            series: m.series || '',
            alias: m.alias || '',
            upstream_model_id: m.upstream_model_id || '',
            provider_name: m.provider_name || m.provider || '',
            provider_base_url: m.provider_base_url || m.base_url || '',
            icon_url: safeSeriesIconUrl(m.icon_url),
            series_icon_url: safeSeriesIconUrl(m.series_icon_url) || (window.ModelIcon?.resolveModelIconUrl(m) || '/icons/series/generic-model.svg')
          }))
          .sort((a, b) => {
            const pa = (a.provider_name || '').localeCompare(b.provider_name || '', 'zh');
            if (pa !== 0) return pa;
            return (a.name || '').localeCompare(b.name || '', 'zh');
          });
        if (selected?.id) {
          const latest = models.find(m => String(m.id) === String(selected.id));
          if (latest) {
            const refreshed = {
              id: latest.id,
              model_id: latest.model_id || latest.id,
              name: latest.name || latest.id,
              series: latest.series || '',
              alias: latest.alias || '',
              upstream_model_id: latest.upstream_model_id || '',
              provider_name: latest.provider_name || '',
              provider_base_url: latest.provider_base_url || '',
              icon_url: safeSeriesIconUrl(latest.icon_url),
              series_icon_url: safeSeriesIconUrl(latest.series_icon_url) || (window.ModelIcon?.resolveModelIconUrl(latest) || '/icons/series/generic-model.svg')
            };
            this._setScriptAiModel(refreshed);
            const currentEl = document.querySelector('.script-ai-model-picker-current');
            if (currentEl) setHTML(currentEl, `${t('当前：')}${this._formatScriptAiModelLabel(refreshed)}`);
          }
        }
        render();
        searchEl.focus();
      } catch (e) {
        listEl.innerHTML = `<div style="padding:24px;text-align:center;color:var(--destructive);font-size:13px;">${escHtml(e.message || t('加载失败'))}</div>`;
      }
    },

    // 显示脚本错误对话框（含 AI 分析和修复功能）
    async _showScriptErrorDialog(providerId, errMsg) {
      // 获取当前脚本内容
      let currentScript = '';
      try {
        const provRes = await fetch('/api/admin/providers');
        const providers = await provRes.json();
        const p = providers.find(pr => pr.id === providerId);
        currentScript = p?.key_script || '';
      } catch (e) { /* ignore */ }

      this._scriptAiModel = this._getScriptAiModel();
      const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

      const content = `
        <div style="max-height:60vh;overflow-y:auto;">
          <div style="background:var(--destructive-bg,rgba(239,68,68,0.08));border:1px solid var(--destructive,var(--danger));border-radius:8px;padding:12px;margin-bottom:12px;">
            <div style="font-weight:600;color:var(--destructive,var(--danger));margin-bottom:8px;">${t('❌ 密钥刷新失败')}</div>
            <pre style="white-space:pre-wrap;word-break:break-all;font-size:13px;margin:0;max-height:200px;overflow-y:auto;color:var(--foreground);">${escHtml(errMsg)}</pre>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 12px;margin-bottom:12px;border:1px solid var(--border);border-radius:8px;background:var(--card);">
            <div style="min-width:0;flex:1;">
              <div style="font-size:12px;color:var(--muted-foreground);margin-bottom:2px;">${t('AI 辅助模型')}</div>
              <div id="scriptAiModelLabel" style="font-size:13px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${this._formatScriptAiModelLabel(this._scriptAiModel)}</div>
            </div>
            <button type="button" class="blora-button" id="scriptAiSelectModelBtn" data-variant="secondary" data-size="sm">${t('选择模型')}</button>
          </div>
          <div id="aiAnalysisSection" style="display:none;">
            <div style="font-weight:600;margin-bottom:8px;display:flex;align-items:center;gap:6px;">
              <span>🤖</span> ${t('AI 分析结果')}
            </div>
            <div id="aiAnalysisContent" style="background:var(--card);border:1px solid var(--border);border-radius:8px;padding:12px;font-size:13px;line-height:1.6;white-space:pre-wrap;max-height:300px;overflow-y:auto;"></div>
          </div>
          <div id="aiFixSection" style="display:none;margin-top:12px;">
            <div style="font-weight:600;margin-bottom:8px;display:flex;align-items:center;gap:6px;">
              <span>🔧</span> ${t('AI 修复代码')}
            </div>
            <div id="aiFixContent" style="background:var(--card);border:1px solid var(--border);border-radius:8px;padding:12px;font-size:13px;line-height:1.6;white-space:pre-wrap;max-height:300px;overflow-y:auto;font-family:monospace;"></div>
          </div>
        </div>
      `;

      const modal = Dialog.showModal({
        title: t('脚本执行错误'),
        content: content,
        width: 600,
        footer: `
          <button class="blora-button" id="aiAnalyzeBtn" data-variant="primary">${t('🤖 让 AI 分析错误并给出修改建议')}</button>
          <button class="blora-button" id="aiFixBtn" style="display:none;" data-variant="secondary">${t('🔧 让 AI 修复错误')}</button>
          <button class="blora-button" id="aiApplyBtn" style="display:none;" data-variant="primary">${t('✅ 应用修复代码')}</button>
        `
      });

      const getSelectedModelId = () => {
        const m = this._scriptAiModel || this._getScriptAiModel();
        return m?.id || null;
      };

      document.getElementById('scriptAiSelectModelBtn').onclick = () => {
        this._openScriptAiModelPicker((model) => {
          this._scriptAiModel = model;
          this._updateScriptAiModelLabel();
        });
      };

      // AI 分析按钮
      document.getElementById('aiAnalyzeBtn').onclick = async () => {
        const btn = document.getElementById('aiAnalyzeBtn');
        btn.disabled = true;
        setButtonLoading(btn, t('AI 分析中...'));

        const section = document.getElementById('aiAnalysisSection');
        const contentEl = document.getElementById('aiAnalysisContent');
        section.style.display = 'block';
        setHTML(contentEl, '<span style="color:var(--muted-foreground);">' + t('正在分析，请稍候...') + '</span>');

        let fullText = '';

        try {
          const res = await fetch(`/api/admin/providers/${providerId}/analyze-script-error`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              script: currentScript,
              error: errMsg,
              modelId: getSelectedModelId()
            })
          });

          if (!res.ok) {
            const err = await res.json().catch(() => ({ error: t('请求失败') }));
            setHTML(contentEl, `<span style="color:var(--destructive);">${escHtml(err.error || t('AI 分析失败'))}</span>`);
            clearButtonLoading(btn, t('🤖 让 AI 分析错误并给出修改建议'));
            btn.disabled = false;
            return;
          }

          clearChildren(contentEl);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
              if (!line.startsWith('data: ')) continue;
              try {
                const parsed = JSON.parse(line.slice(6));
                if (parsed.done) break;
                if (parsed.content) {
                  fullText += parsed.content;
                  contentEl.textContent = fullText;
                  contentEl.scrollTop = contentEl.scrollHeight;
                }
              } catch (e) { /* ignore */ }
            }
          }

          clearButtonLoading(btn, t('✅ 分析完成'));
          // 显示修复按钮
          const fixBtn = document.getElementById('aiFixBtn');
          if (fixBtn) fixBtn.style.display = '';
        } catch (e) {
          setHTML(contentEl, `${'<span style="color:var(--destructive);">' + t('请求失败:')}${escHtml(e.message)}</span>`);
          clearButtonLoading(btn, t('🤖 让 AI 分析错误并给出修改建议'));
          btn.disabled = false;
        }

        // 存储分析结果供修复使用
        this._lastAnalysis = fullText;
      };

      // AI 修复按钮
      document.getElementById('aiFixBtn').onclick = async () => {
        const fixBtn = document.getElementById('aiFixBtn');
        fixBtn.disabled = true;
        setButtonLoading(fixBtn, t('AI 修复中...'));

        // 显示修复输出区域
        const fixSection = document.getElementById('aiFixSection');
        const fixContent = document.getElementById('aiFixContent');
        if (fixSection) fixSection.style.display = 'block';
        if (fixContent) {
          setHTML(fixContent, '<span style="color:var(--muted-foreground);">' + t('正在生成修复代码，请稍候...') + '</span>');
        }

        let fullText = '';

        try {
          const res = await fetch(`/api/admin/providers/${providerId}/fix-script`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              script: currentScript,
              error: errMsg,
              analysis: this._lastAnalysis || '',
              modelId: getSelectedModelId()
            })
          });

          if (!res.ok) {
            const err = await res.json().catch(() => ({ error: t('请求失败') }));
            if (fixContent) setHTML(fixContent, `<span style="color:var(--destructive);">${escHtml(err.error || t('AI 修复失败'))}</span>`);
            clearButtonLoading(fixBtn, t('🔧 让 AI 修复错误'));
            fixBtn.disabled = false;
            return;
          }

          if (fixContent) clearChildren(fixContent);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let fixedScript = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
              if (!line.startsWith('data: ')) continue;
              try {
                const parsed = JSON.parse(line.slice(6));
                if (parsed.done) {
                  fixedScript = parsed.fixedScript || fullText;
                  break;
                }
                if (parsed.content) {
                  fullText += parsed.content;
                  if (fixContent) {
                    fixContent.textContent = fullText;
                    fixContent.scrollTop = fixContent.scrollHeight;
                  }
                }
              } catch (e) { /* ignore */ }
            }
            if (fixedScript) break;
          }

          // 清理 markdown 代码块标记
          if (!fixedScript) {
            fixedScript = fullText.replace(/^```(?:javascript|js)?\s*\n/i, '').replace(/\n```\s*$/, '').trim();
          }

          clearButtonLoading(fixBtn, t('✅ 修复完成'));

          if (fixedScript) {
            // 显示应用按钮
            const applyBtn = document.getElementById('aiApplyBtn');
            if (applyBtn) {
              applyBtn.style.display = '';
              applyBtn.onclick = () => {
                modal.close();
                const scriptTextarea = document.getElementById('providerKeyScript');
                if (scriptTextarea) {
                  scriptTextarea.value = fixedScript;
                  scriptTextarea.dispatchEvent(new Event('input', { bubbles: true }));
                }
                alert(t('✅ AI 已修复脚本，请检查后保存'));
              };
            }
          } else {
            if (fixContent) appendHTML(fixContent, '<br><span style="color:var(--destructive);">' + t('⚠️ AI 未能生成修复代码') + '</span>');
            clearButtonLoading(fixBtn, t('🔧 让 AI 修复错误'));
            fixBtn.disabled = false;
          }
        } catch (e) {
          if (fixContent) setHTML(fixContent, `${'<span style="color:var(--destructive);">' + t('请求失败:')}${escHtml(e.message)}</span>`);
          clearButtonLoading(fixBtn, t('🔧 让 AI 修复错误'));
          fixBtn.disabled = false;
        }
      };
    },

    // 填充脚本示例
    fillKeyScriptExample(type) {
      const example = this._keyScriptExamples[type];
      if (!example) return;
      const textarea = document.getElementById('providerKeyScript');
      if (textarea) {
        textarea.value = example;
        textarea.focus();
      }
    },

    // 复制脚本文档
    copyKeyScriptDoc() {
      const doc = `CrewRouter 密钥刷新脚本开发文档
  ================================

  【执行方式】
  脚本被包装为 async function(ctx) 执行，支持 await。

  【上下文变量 ctx】
    ctx.baseUrl       — 供应商 Base URL（已去除尾部 /）
    ctx.providerId     — 供应商 ID
    ctx.providerName   — 供应商名称
    ctx.currentKey     — 当前缓存的密钥（首次刷新时为空字符串）
    ctx.fetch          — 全局 fetch 函数，可直接发 HTTP 请求

  【返回值】
    方式一：直接返回密钥字符串
      return 'sk-xxx'

    方式二：返回对象（可指定过期时间）
      return { key: 'sk-xxx', expiresIn: 3600 }

    expiresIn 单位为秒，会覆盖「刷新间隔」设置。
    支持的别名：access_token / token / expires_in

  【错误处理】
    脚本抛出异常时，系统保留旧密钥并在 60 秒后重试。
    建议用 try/catch 包裹请求并抛出有意义的错误信息。

  【示例 1：OAuth2 Client Credentials】
  async function(ctx) {
    const resp = await ctx.fetch('https://auth.example.com/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: 'YOUR_CLIENT_ID',
        client_secret: 'YOUR_CLIENT_SECRET',
        scope: 'api.access'
      })
    });
    if (!resp.ok) throw new Error(t('Token 请求失败: ') + resp.status);
    const data = await resp.json();
    return { key: data.access_token, expiresIn: data.expires_in };
  }

  【示例 2：账密登录获取 Token】
  async function(ctx) {
    const resp = await ctx.fetch(ctx.baseUrl + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'user', password: 'pass' })
    });
    if (!resp.ok) throw new Error(t('登录失败: ') + resp.status);
    const data = await resp.json();
    return { key: data.token, expiresIn: data.expires_in || 7200 };
  }

  【示例 3：旧密钥换新密钥】
  async function(ctx) {
    const resp = await ctx.fetch(ctx.baseUrl + '/key/rotate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + ctx.currentKey
      }
    });
    if (!resp.ok) throw new Error(t('轮换失败: ') + resp.status);
    const data = await resp.json();
    return { key: data.api_key, expiresIn: data.ttl };
  }

  【示例 4：AWS STS 临时凭证】
  async function(ctx) {
    // 需要 AWS SDK 或手动签名，此处用简化示例
    const resp = await ctx.fetch('https://sts.amazonaws.com/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'Action=GetCallerIdentity&Version=2011-06-15'
    });
    // 实际需根据 AWS 响应格式解析
    const data = await resp.json();
    return { key: data.Credentials.AccessKeyId, expiresIn: 3600 };
  }`;

      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(doc);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = doc;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };

      doCopy().then(ok => {
        if (ok) alert(t('文档已复制到剪贴板'));
      }).catch(() => alert(t('复制失败')));
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
