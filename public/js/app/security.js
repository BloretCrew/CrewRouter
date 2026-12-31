// public/js/app/security.js — 12 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  document.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-account-unbind]');
    if (!button || !window.app || typeof window.app.unbindAccount !== 'function') return;
    event.preventDefault();
    window.app.unbindAccount(button.dataset.accountUnbind);
  });
  Object.assign(parts, {
    // ========== 账号绑定 ==========
    async loadAccountBindings() {
      const list = document.getElementById('accountBindingsList');
      if (!list) return;
      try {
        const res = await fetch('/api/account-bindings', { credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('加载账号绑定失败'));
        const providers = (data.providers || []).filter(item => item.available || item.bound);
        if (!providers.length) {
          list.innerHTML = `<li style="list-style:none;padding:12px 0;color:var(--lg-fg-secondary);font-size:13px;">${escapeHtml(t('当前实例没有可用的第三方账号绑定。'))}</li>`;
          return;
        }
        list.innerHTML = providers.map((item, index) => {
          const statusText = item.bound ? t('已绑定') : t('未绑定');
          const statusColor = item.bound ? 'var(--lg-green-ink)' : 'var(--lg-fg-secondary)';
          const statusBackground = item.bound ? 'color-mix(in oklch, var(--lg-green) 12%, transparent)' : 'var(--lg-group-bg)';
          const detail = item.detail
            ? `<p style="margin:4px 0 0;font-size:12px;color:var(--lg-fg-secondary);word-break:break-all;">${escapeHtml(item.detail)}</p>`
            : '';
          let action;
          if (item.bound) {
            action = item.canUnbind
              ? `<button type="button" class="blora-button"  data-variant="secondary" data-size="sm" data-account-unbind="${escapeHtml(item.provider)}">${escapeHtml(t('解绑'))}</button>`
              : `<span style="font-size:12px;color:var(--lg-fg-secondary);">${escapeHtml(t('当前唯一登录方式'))}</span>`;
          } else if (item.canBind) {
            action = `<a class="blora-button"  data-variant="secondary" data-size="sm" href="/auth/${encodeURIComponent(item.provider)}?bind=1" data-account-bind="${escapeHtml(item.provider)}">${escapeHtml(t('绑定'))}</a>`;
          } else {
            action = `<span style="font-size:12px;color:var(--lg-fg-secondary);">${escapeHtml(t('当前不可用'))}</span>`;
          }
          return `<li style="list-style:none;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 0;${index ? 'border-top:1px solid var(--lg-divider);' : ''}">
            <div style="min-width:0;">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong style="font-size:14px;">${escapeHtml(item.label || item.provider)}</strong>
                <span style="padding:2px 8px;border-radius:12px;font-size:12px;color:${statusColor};background:${statusBackground};">${escapeHtml(statusText)}</span>
              </div>
              ${detail}
            </div>
            <div style="flex-shrink:0;">${action}</div>
          </li>`;
        }).join('');
      } catch (error) {
        list.innerHTML = `<li style="list-style:none;padding:12px 0;color:var(--lg-red-ink);font-size:13px;">${escapeHtml(error.message || t('加载账号绑定失败'))}</li>`;
      }
    },

    bindAccount(provider) {
      const targets = {
        github: '/auth/github?bind=1',
        claude: '/auth/claude?bind=1',
        google: '/auth/google?bind=1',
        apple: '/auth/apple?bind=1',
        x: '/auth/x?bind=1',
        openai: '/auth/openai?bind=1',
        linuxdo: '/auth/linuxdo?bind=1',
        discord: '/auth/discord?bind=1',
        microsoft: '/auth/microsoft?bind=1',
        qq: '/auth/qq?bind=1',
        wechat: '/auth/wechat?bind=1',
        dingtalk: '/auth/dingtalk?bind=1',
        feishu: '/auth/feishu?bind=1',
        passport: '/auth/passport?bind=1',
      };
      if (!targets[provider]) return;
      window.location.href = targets[provider];
    },

    async unbindAccount(provider) {
      if (!await confirm(t('确定解绑该账号吗？解绑后将无法再用它登录。'))) return;
      const status = document.getElementById('accountBindingStatus');
      try {
        const res = await fetch(`/api/account-bindings/${encodeURIComponent(provider)}/unbind`, {
          method: 'POST',
          headers: await this._csrfHeaders(),
          credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('解绑失败'));
        if (status) {
          status.textContent = t('已解绑');
          status.style.color = 'var(--lg-green-ink)';
        }
        await this.loadAccountBindings();
      } catch (error) {
        if (status) {
          status.textContent = error.message || t('解绑失败');
          status.style.color = 'var(--lg-red-ink)';
        }
      }
    },

    // ========== 2FA 管理 ==========
    async load2FAStatus() {
      try {
        const res = await fetch('/api/2fa/status', { credentials: 'same-origin' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('获取 2FA 状态失败'));

        const statusBadge = document.getElementById('twoFactorStatus');
        const setupDiv = document.getElementById('twoFactorSetup');
        const disableDiv = document.getElementById('twoFactorDisable');
        const startBtn = document.getElementById('tfaStartBtn');

        if (!statusBadge) return;

        if (data.enabled) {
          statusBadge.textContent = t('已启用');
          statusBadge.style.background = 'color-mix(in oklch, var(--lg-green) 12%, transparent)';
          statusBadge.style.color = 'var(--lg-green-ink)';
          if (setupDiv) setupDiv.style.display = 'none';
          if (disableDiv) disableDiv.style.display = 'block';
          if (startBtn) startBtn.style.display = 'none';
        } else {
          statusBadge.textContent = t('未启用');
          statusBadge.style.background = 'color-mix(in oklch, var(--lg-red) 12%, transparent)';
          statusBadge.style.color = 'var(--lg-red-ink)';
          // 未在引导流程中时隐藏 setup；保留用户已打开的 setup 区域
          if (setupDiv && setupDiv.dataset.active !== '1') {
            setupDiv.style.display = 'none';
          }
          if (disableDiv) disableDiv.style.display = 'none';
          if (startBtn) {
            startBtn.style.display = setupDiv?.dataset.active === '1' ? 'none' : '';
          }
        }
      } catch (error) {
        console.error(t('加载 2FA 状态失败:'), error);
      }
    },

    async generate2FA() {
      const statusEl = document.getElementById('tfaSetupStatus');
      const startBtn = document.getElementById('tfaStartBtn');
      const setupDiv = document.getElementById('twoFactorSetup');

      try {
        if (startBtn) {
          startBtn.disabled = true;
          setButtonLoading(startBtn, t('生成中…'));
        }
        if (statusEl) {
          statusEl.textContent = '';
        }

        const res = await fetch('/api/2fa/generate', { credentials: 'same-origin' });
        const data = await res.json();

        if (!res.ok || !data.qrcode) {
          throw new Error(data.error || t('生成二维码失败'));
        }

        const qr = document.getElementById('twoFactorQR');
        const secretEl = document.getElementById('twoFactorSecret');
        if (qr) qr.src = data.qrcode;
        if (secretEl) secretEl.textContent = data.secret;
        if (setupDiv) {
          setupDiv.style.display = 'block';
          setupDiv.dataset.active = '1';
        }
        if (startBtn) startBtn.style.display = 'none';

        const codeInput = document.getElementById('tfaVerifyCode');
        if (codeInput) {
          codeInput.value = '';
          codeInput.focus();
        }
      } catch (error) {
        console.error(t('生成 2FA 失败:'), error);
        if (statusEl) {
          statusEl.textContent = error.message || t('生成 2FA 失败');
          statusEl.style.color = 'var(--lg-red-ink)';
        } else {
          alert(t('生成 2FA 失败: ') + (error.message || t('未知错误')));
        }
        // 确保 setup 区域可见以显示错误
        if (setupDiv) {
          setupDiv.style.display = 'block';
          setupDiv.dataset.active = '1';
        }
      } finally {
        if (startBtn) {
          startBtn.disabled = false;
          clearButtonLoading(startBtn, t('启用 2FA'));
        }
      }
    },

    cancel2FASetup() {
      const setupDiv = document.getElementById('twoFactorSetup');
      const startBtn = document.getElementById('tfaStartBtn');
      const statusEl = document.getElementById('tfaSetupStatus');
      const codeInput = document.getElementById('tfaVerifyCode');
      if (setupDiv) {
        setupDiv.style.display = 'none';
        setupDiv.dataset.active = '0';
      }
      if (startBtn) startBtn.style.display = '';
      if (statusEl) statusEl.textContent = '';
      if (codeInput) codeInput.value = '';
    },

    async enable2FA() {
      const codeInput = document.getElementById('tfaVerifyCode');
      const code = (codeInput?.value || '').replace(/\s/g, '');
      const statusEl = document.getElementById('tfaSetupStatus');
      const enableBtn = document.getElementById('tfaEnableBtn');

      if (!code || !/^\d{6}$/.test(code)) {
        if (statusEl) {
          statusEl.textContent = t('请输入6位验证码');
          statusEl.style.color = 'var(--lg-red-ink)';
        }
        return;
      }

      try {
        if (enableBtn) enableBtn.disabled = true;
        const res = await fetch('/api/2fa/enable', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ token: code }),
        });
        const data = await res.json();

        if (data.success) {
          if (statusEl) {
            statusEl.textContent = t('2FA 已成功启用');
            statusEl.style.color = 'var(--lg-green-ink)';
          }
          const setupDiv = document.getElementById('twoFactorSetup');
          if (setupDiv) setupDiv.dataset.active = '0';
          setTimeout(() => this.load2FAStatus(), 600);
        } else {
          if (statusEl) {
            statusEl.textContent = data.error || t('验证失败');
            statusEl.style.color = 'var(--lg-red-ink)';
          }
        }
      } catch (error) {
        if (statusEl) {
          statusEl.textContent = t('请求失败');
          statusEl.style.color = 'var(--lg-red-ink)';
        }
      } finally {
        if (enableBtn) enableBtn.disabled = false;
      }
    },

    async disable2FA() {
      const password = document.getElementById('tfaDisablePassword')?.value || '';
      const statusEl = document.getElementById('tfaDisableStatus');

      if (!password) {
        if (statusEl) {
          statusEl.textContent = t('请输入密码');
          statusEl.style.color = 'var(--lg-red-ink)';
        }
        return;
      }

      if (!await confirm(t('确定要关闭双重认证吗？'))) return;

      try {
        const res = await fetch('/api/2fa/disable', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ password }),
        });
        const data = await res.json();

        if (data.success) {
          if (statusEl) {
            statusEl.textContent = t('2FA 已关闭');
            statusEl.style.color = 'var(--lg-green-ink)';
          }
          const pwdInput = document.getElementById('tfaDisablePassword');
          if (pwdInput) pwdInput.value = '';
          setTimeout(() => this.load2FAStatus(), 600);
        } else {
          if (statusEl) {
            statusEl.textContent = data.error || t('关闭失败');
            statusEl.style.color = 'var(--lg-red-ink)';
          }
        }
      } catch (error) {
        if (statusEl) {
          statusEl.textContent = t('请求失败');
          statusEl.style.color = 'var(--lg-red-ink)';
        }
      }
    },

    // ========== PassKey 管理 ==========

    // base64url 转 ArrayBuffer
    base64urlToBuffer(base64url) {
      if (!base64url) return new ArrayBuffer(0);

      let base64 = String(base64url)
        .replace(/-/g, '+')
        .replace(/_/g, '/');

      const pad = base64.length % 4;
      if (pad) {
        base64 += '='.repeat(4 - pad);
      }

      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes.buffer;
    },

    // ArrayBuffer 转 base64url
    bufferToBase64url(buffer) {
      if (!buffer) return '';
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');
    },

    // 将服务端 PublicKey*OptionsJSON 转为 WebAuthn API 所需的 ArrayBuffer 字段
    preparePublicKeyOptions(options) {
      if (!options) return options;

      const result = { ...options };

      if (result.challenge && typeof result.challenge === 'string') {
        result.challenge = this.base64urlToBuffer(result.challenge);
      }

      if (result.user && result.user.id && typeof result.user.id === 'string') {
        result.user = {
          ...result.user,
          id: this.base64urlToBuffer(result.user.id),
        };
      }

      if (result.allowCredentials && Array.isArray(result.allowCredentials)) {
        result.allowCredentials = result.allowCredentials.map(cred => ({
          ...cred,
          id: typeof cred.id === 'string' ? this.base64urlToBuffer(cred.id) : cred.id,
        }));
      }

      if (result.excludeCredentials && Array.isArray(result.excludeCredentials)) {
        result.excludeCredentials = result.excludeCredentials.map(cred => ({
          ...cred,
          id: typeof cred.id === 'string' ? this.base64urlToBuffer(cred.id) : cred.id,
        }));
      }

      return result;
    },

    preparePublicKeyResponse(credential, kind = 'registration') {
      if (!credential) return credential;

      const rawIdBase64url = this.bufferToBase64url(credential.rawId);
      const clientExtensionResults =
        typeof credential.getClientExtensionResults === 'function'
          ? credential.getClientExtensionResults()
          : {};

      const response = {
        clientDataJSON: this.bufferToBase64url(credential.response.clientDataJSON),
      };

      if (kind === 'registration') {
        response.attestationObject = this.bufferToBase64url(credential.response.attestationObject);
        if (typeof credential.response.getTransports === 'function') {
          try {
            response.transports = credential.response.getTransports();
          } catch (_) {
            /* ignore */
          }
        }
      } else {
        response.authenticatorData = this.bufferToBase64url(credential.response.authenticatorData);
        response.signature = this.bufferToBase64url(credential.response.signature);
        if (credential.response.userHandle) {
          response.userHandle = this.bufferToBase64url(credential.response.userHandle);
        }
      }

      return {
        id: rawIdBase64url,
        rawId: rawIdBase64url,
        type: credential.type,
        authenticatorAttachment: credential.authenticatorAttachment || undefined,
        clientExtensionResults,
        response,
      };
    },

    async loadPasskeys() {
      try {
        const res = await fetch('/api/passkey/list', { credentials: 'same-origin' });
        if (!res.ok) return;
        const passkeys = await res.json();
        if (!Array.isArray(passkeys)) return;

        const container = document.getElementById('passkeyList');
        if (!container) return;

        if (passkeys.length === 0) {
          setHTML(container, '<li style="color:var(--lg-fg-secondary);text-align:center;padding:20px;font-size:14px;">' + t('暂无绑定的通行密钥') + '</li>');
          return;
        }

        setHTML(container, passkeys.map(pk => {
          const safeId = (pk.credentialID || '').replace(/'/g, "\\'");
          const deviceLabel = pk.deviceType === 'multiDevice' ? t('同步通行密钥') : t('本机通行密钥');
          return `
          <li style="display:flex;justify-content:space-between;align-items:center;padding:12px;border-bottom:1px solid var(--lg-divider);">
            <div>
              <div style="font-weight:500;">${deviceLabel}</div>
              <div style="font-size:12px;color:var(--lg-fg-secondary);font-family:monospace;">
                ID: ${pk.credentialID ? pk.credentialID.substring(0, 12) + '...' : 'Unknown'}
              </div>
              <div style="font-size:12px;color:var(--lg-fg-secondary);">
                ${t('创建于:')} ${pk.createdAt ? CRTime.formatDate(pk.createdAt) : t('未知')}
              </div>
            </div>
            <button class="blora-button" onclick="app.deletePasskey('${safeId}')" data-variant="danger" data-size="sm">${t('删除')}</button>
          </li>`;
        }).join(''));
      } catch (error) {
        console.error(t('加载 PassKey 列表失败:'), error);
      }
    },

    async registerPasskey() {
      const statusEl = document.getElementById('passkeyStatus');
      const setStatus = (msg, ok) => {
        if (!statusEl) return;
        statusEl.textContent = msg;
        statusEl.style.color = ok ? 'var(--lg-green-ink)' : 'var(--lg-red-ink)';
      };

      if (!window.PublicKeyCredential) {
        setStatus(t('当前浏览器不支持通行密钥'), false);
        alert(t('当前浏览器不支持通行密钥（WebAuthn）'));
        return;
      }

      try {
        setStatus(t('正在获取注册选项…'), true);
        const res = await fetch('/api/passkey/register/options', { credentials: 'same-origin' });
        const options = await res.json();
        if (!res.ok) {
          throw new Error(options.error || t('获取注册选项失败'));
        }

        const publicKeyOptions = this.preparePublicKeyOptions(options);
        setStatus(t('请在系统提示中完成验证…'), true);

        const credential = await navigator.credentials.create({
          publicKey: publicKeyOptions,
        });

        if (!credential) {
          throw new Error(t('用户取消了通行密钥创建'));
        }

        const serializedCredential = this.preparePublicKeyResponse(credential, 'registration');

        const verifyRes = await fetch('/api/passkey/register/verify', {
          method: 'POST',
          headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
          credentials: 'same-origin',
          body: JSON.stringify(serializedCredential),
        });

        const verifyData = await verifyRes.json();
        if (verifyData.success) {
          setStatus(t('通行密钥注册成功'), true);
          alert(t('PassKey 注册成功'));
          this.loadPasskeys();
        } else {
          throw new Error(verifyData.error || t('未知错误'));
        }
      } catch (error) {
        console.error(t('PassKey 注册失败:'), error);
        const msg = error.name === 'NotAllowedError'
          ? t('操作已取消或超时')
          : (error.message || t('注册失败'));
        setStatus(msg, false);
        alert(t('PassKey 注册失败: ') + msg);
      }
    },

    async deletePasskey(credentialID) {
      if (!await confirm(t('确定要删除此通行密钥吗？'))) return;

      try {
        const res = await fetch(`/api/passkey/${encodeURIComponent(credentialID)}`, {
          method: 'DELETE',
          headers: await this._csrfHeaders(),
          credentials: 'same-origin',
        });

        if (res.ok) {
          alert(t('PassKey 已删除'));
          this.loadPasskeys();
        } else {
          const data = await res.json().catch(() => ({}));
          alert(t('删除失败: ') + (data.error || t('未知错误')));
        }
      } catch (error) {
        alert(t('删除失败'));
      }
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
