// 会话级 sudo 的前端控制器：连接器管理等敏感操作在缺少 sudo 时弹出
// TOTP / 通行密钥二次验证，成功后重试原操作。
(function () {
  'use strict';

  const DEFAULT_SCOPE = 'connector.manage';

  function tr(key) {
    return typeof window.t === 'function' ? window.t(key) : key;
  }

  function fromBase64url(value) {
    const base64 = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function toBase64url(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function credentialJSON(credential) {
    if (credential && typeof credential.toJSON === 'function') return credential.toJSON();
    return {
      id: credential.id,
      rawId: toBase64url(credential.rawId),
      type: credential.type,
      response: {
        clientDataJSON: toBase64url(credential.response.clientDataJSON),
        authenticatorData: toBase64url(credential.response.authenticatorData),
        signature: toBase64url(credential.response.signature),
        userHandle: credential.response.userHandle ? toBase64url(credential.response.userHandle) : null,
      },
      clientExtensionResults: credential.getClientExtensionResults?.() || {},
    };
  }

  function prepareRequestOptions(options) {
    return {
      ...options,
      challenge: fromBase64url(options.challenge),
      allowCredentials: (options.allowCredentials || []).map((item) => ({
        ...item,
        id: fromBase64url(item.id),
      })),
    };
  }

  async function csrfHeaders(extra = {}) {
    const headers = { ...extra };
    if (window.app && typeof window.app._csrfHeaders === 'function') {
      try { return await window.app._csrfHeaders(extra); } catch (_) { return headers; }
    }
    try {
      const response = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      const data = response.ok ? await response.json() : {};
      if (data.token) headers['X-CSRF-Token'] = data.token;
    } catch (_) {}
    return headers;
  }

  async function request(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', ...options });
    let data = {};
    try { data = await response.json(); } catch (_) {}
    return { response, data };
  }

  async function getStatus(scope = DEFAULT_SCOPE) {
    const { response, data } = await request(`/api/security/sudo?scope=${encodeURIComponent(scope)}`);
    if (!response.ok) return { active: false };
    return data.sudo || { active: false };
  }

  async function getMethods(scope = DEFAULT_SCOPE) {
    const { response, data } = await request(`/api/security/step-up/methods?scope=${encodeURIComponent(scope)}`);
    if (!response.ok) return { methods: [], sudo: { active: false } };
    return data;
  }

  function formatRemaining(ms) {
    const total = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function showError(host, message) {
    if (!host) return;
    host.textContent = message;
    host.hidden = !message;
  }

  async function prompt(scope = DEFAULT_SCOPE) {
    if (typeof Dialog === 'undefined') throw new Error(tr('无法打开二次验证窗口'));
    const methods = await getMethods(scope);
    if (methods.sudo?.active) return methods.sudo;
    if (!methods.methods || !methods.methods.length) {
      await Dialog.alert(tr('需要二次验证'), tr('请先在安全设置中启用双重认证或注册通行密钥。'));
      return null;
    }

    const totpEnabled = (methods.methods || []).includes('totp');
    const passkeyEnabled = (methods.methods || []).includes('passkey');
    const content = `<div class="ba-step-up">
      <p>${tr('敏感操作需要二次验证。验证成功后，一段时间内无需再次输入。')}</p>
      <div class="ba-step-up__error" data-step-up-error hidden></div>
      ${totpEnabled ? `<div class="ba-step-up__method" data-step-up-totp>
        <label for="baStepUpTotp">${tr('验证器验证码')}</label>
        <div class="ba-step-up__row">
          <input id="baStepUpTotp" class="blora-input input" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="000000">
          <button type="button" class="blora-button" data-variant="primary" data-step-up-totp-submit>${tr('验证')}</button>
        </div>
      </div>` : ''}
      ${passkeyEnabled ? `<div class="ba-step-up__method">
        <button type="button" class="blora-button" data-variant="outline" data-step-up-passkey>${tr('使用通行密钥验证')}</button>
      </div>` : ''}
      ${!totpEnabled && methods.reasons?.totp ? `<p class="ba-step-up__hint">${tr('TOTP 尚未配置。')}</p>` : ''}
      ${!passkeyEnabled && methods.reasons?.passkey ? `<p class="ba-step-up__hint">${tr('尚未注册通行密钥。')}</p>` : ''}
    </div>`;
    const modal = Dialog.showModal({
      title: tr('二次验证'),
      width: 460,
      content,
      footer: `<button type="button" class="blora-button" data-variant="outline" data-step-up-cancel>${tr('取消')}</button>`,
    });
    const element = modal.element;
    const errorHost = element.querySelector('[data-step-up-error]');
    let finished = false;
    element.addEventListener('blora-close', () => { finished = true; }, { once: true });
    element.querySelector('[data-step-up-cancel]')?.addEventListener('click', () => modal.close(null));

    const finish = (state) => {
      if (finished) return;
      finished = true;
      modal.close(state);
      return state;
    };

    const submitTotp = async () => {
      const totp = element.querySelector('#baStepUpTotp')?.value.trim() || '';
      if (!/^\d{6}$/.test(totp)) { showError(errorHost, tr('请输入 6 位验证码')); return; }
      showError(errorHost, '');
      const submit = element.querySelector('[data-step-up-totp-submit]');
      if (submit) submit.disabled = true;
      try {
        const { response, data } = await request('/api/security/step-up', {
          method: 'POST',
          headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ method: 'totp', totp, scope }),
        });
        if (!response.ok) throw new Error(data.error || tr('验证失败'));
        return finish(data.sudo || { active: true });
      } catch (error) {
        showError(errorHost, error.message);
        return null;
      } finally {
        if (submit) submit.disabled = false;
      }
    };

    element.querySelector('[data-step-up-totp-submit]')?.addEventListener('click', submitTotp);
    element.querySelector('#baStepUpTotp')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); submitTotp(); }
    });

    element.querySelector('[data-step-up-passkey]')?.addEventListener('click', async () => {
      showError(errorHost, '');
      const button = element.querySelector('[data-step-up-passkey]');
      if (button) button.disabled = true;
      try {
        if (!window.PublicKeyCredential || !navigator.credentials) throw new Error(tr('当前浏览器不支持通行密钥'));
        const optionsResult = await request('/api/security/step-up/passkey/options', {
          method: 'POST',
          headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ scope }),
        });
        if (!optionsResult.response.ok) throw new Error(optionsResult.data.error || tr('获取通行密钥选项失败'));
        const options = optionsResult.data;
        const credential = await navigator.credentials.get({ publicKey: prepareRequestOptions(options) });
        const verify = await request('/api/security/step-up', {
          method: 'POST',
          headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ method: 'passkey', passkey: credentialJSON(credential), challenge: options.challenge, scope }),
        });
        if (!verify.response.ok) throw new Error(verify.data.error || tr('通行密钥验证失败'));
        return finish(verify.data.sudo || { active: true });
      } catch (error) {
        showError(errorHost, error.message || tr('通行密钥验证失败'));
        return null;
      } finally {
        if (button) button.disabled = false;
      }
    });

    const result = await modal.promise;
    return result && typeof result === 'object' ? result : null;
  }

  async function ensureSudo(scope = DEFAULT_SCOPE) {
    const state = await getStatus(scope);
    if (state.active) return state;
    const granted = await prompt(scope);
    if (!granted) {
      const error = new Error(tr('已取消二次验证'));
      error.code = 'step_up_cancelled';
      throw error;
    }
    return granted;
  }

  function isStepUpRequired(response, data) {
    return response && response.status === 401 && data && data.code === 'step_up_required';
  }

  window.BloraStepUp = { ensureSudo, prompt, getStatus, getMethods, isStepUpRequired, formatRemaining };
})();
