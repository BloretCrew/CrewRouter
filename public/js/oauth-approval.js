(function () {
  'use strict';

  let fieldSeq = 0;

  function fromBase64url(value) {
    return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  }

  function base64url(value) {
    return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function credentialJSON(credential) {
    if (credential.toJSON) return credential.toJSON();
    const response = credential.response;
    return { id: credential.id, rawId: base64url(response.clientDataJSON), type: credential.type,
      response: { clientDataJSON: base64url(response.clientDataJSON), authenticatorData: base64url(response.authenticatorData),
        signature: base64url(response.signature), userHandle: response.userHandle ? base64url(response.userHandle) : null },
      clientExtensionResults: credential.getClientExtensionResults() };
  }

  function attach(form, verification) {
    if (!form || !verification?.required) return;
    if (form.dataset.oauthApprovalBound === '1') return;
    form.dataset.oauthApprovalBound = '1';

    const box = form.querySelector('[data-oauth-verification]');
    const approve = form.querySelector('[value="approve"]');
    const deny = form.querySelector('[value="deny"]');
    if (!box || !approve) return;

    const methods = Array.isArray(verification.methods) ? verification.methods : [];
    const passkey = methods.includes('passkey') && !!window.PublicKeyCredential && !!navigator.credentials?.get;
    const totp = methods.includes('totp');
    const available = [];
    if (passkey) available.push('passkey');
    if (totp) available.push('totp');
    let activeMethod = available[0] || '';
    let busy = false;

    const t = text => (window.I18N ? window.I18N.t(text) : text);
    approve.dataset.defaultLabel = t('同意授权');
    approve.textContent = approve.dataset.defaultLabel;
    approve.disabled = !available.length;

    let tabsWrap = null;
    let totpPanel = null;
    const tabs = {};
    let input = null;

    if (available.length > 1) {
      tabsWrap = document.createElement('div');
      tabsWrap.className = 'oc-verify-switch';
      tabsWrap.setAttribute('role', 'group');
      tabsWrap.setAttribute('aria-label', t('验证方式'));
      [
        { method: 'passkey', label: t('通行密钥') },
        { method: 'totp', label: t('验证器代码') },
      ].forEach(def => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'blora-button oc-verify__tab';
        btn.dataset.method = def.method;
        btn.textContent = def.label;
        btn.setAttribute('aria-pressed', def.method === activeMethod ? 'true' : 'false');
        btn.addEventListener('click', () => {
          if (busy || activeMethod === def.method) return;
          activeMethod = def.method;
          Object.entries(tabs).forEach(([m, b]) => b.setAttribute('aria-pressed', m === activeMethod ? 'true' : 'false'));
          if (totpPanel) totpPanel.hidden = activeMethod !== 'totp';
          showStatus('');
          if (activeMethod === 'totp' && input) input.focus();
        });
        tabs[def.method] = btn;
        tabsWrap.append(btn);
      });
      box.append(tabsWrap);
    }

    if (totp) {
      fieldSeq += 1;
      totpPanel = document.createElement('div');
      totpPanel.className = 'oc-totp-field';
      totpPanel.dataset.panel = 'totp';
      totpPanel.hidden = activeMethod !== 'totp';
      input = document.createElement('input');
      input.type = 'text';
      input.id = `ocTotpInput-${fieldSeq}`;
      input.className = 'blora-input oc-totp-input';
      input.inputMode = 'numeric';
      input.autocomplete = 'one-time-code';
      input.maxLength = 6;
      input.placeholder = '000000';
      input.setAttribute('aria-label', t('六位验证器代码'));
      input.addEventListener('input', () => {
        const digits = input.value.replace(/\D/g, '').slice(0, 6);
        if (input.value !== digits) input.value = digits;
        input.setAttribute('aria-invalid', 'false');
      });
      totpPanel.append(input);
      box.append(totpPanel);
    }

    const status = document.createElement('div');
    status.className = 'oc-verify__status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    box.append(status);
    if (!available.length) showStatus(t('请先在账户安全中设置通行密钥或验证器。'));

    function showStatus(message) {
      status.textContent = message || '';
    }

    async function finish(method) {
      if (busy) return;
      if (method === 'totp') {
        const code = (input?.value || '').trim();
        if (!/^\d{6}$/.test(code)) {
          if (input) {
            input.setAttribute('aria-invalid', 'true');
            input.focus();
          }
          showStatus(t('请输入六位验证器代码。'));
          return;
        }
      }

      busy = true;
      approve.disabled = true;
      if (deny) deny.disabled = true;
      Object.values(tabs).forEach(btn => { btn.disabled = true; });
      approve.textContent = t('验证中…');

      try {
        const fields = Object.fromEntries(new FormData(form));
        fields.decision = 'approve';
        fields.verification_method = method;
        const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': fields._csrf || '' };
        const challengeRes = await fetch('/oauth/authorize/passkey', {
          method: 'POST', headers, credentials: 'same-origin', body: JSON.stringify(fields),
        });
        if (!challengeRes.ok) {
          const detail = await challengeRes.json().catch(() => ({}));
          throw new Error(detail.error_description || t('无法开始验证，请重新打开授权页。'));
        }
        const options = await challengeRes.json();
        fields.challenge = options.challenge;
        if (method === 'passkey') {
          options.challenge = fromBase64url(options.challenge);
          options.allowCredentials = (options.allowCredentials || []).map(item => ({ ...item, id: fromBase64url(item.id) }));
          fields.passkey = credentialJSON(await navigator.credentials.get({ publicKey: options }));
        } else {
          fields.totp = input.value.trim();
        }
        const approved = await fetch(form.action, {
          method: 'POST',
          headers: { ...headers, Accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(fields),
        });
        if (!approved.ok) {
          const error = await approved.json().catch(() => ({}));
          throw new Error(error.error_description || t('验证失败或已过期，请重试。'));
        }
        const data = await approved.json();
        if (data.redirect) {
          window.location.assign(data.redirect);
        } else {
          const suffix = fields.user_code ? `&user_code=${encodeURIComponent(fields.user_code)}` : '';
          window.location.assign(`/oauth/device?approved=1${suffix}`);
        }
      } catch (error) {
        showStatus(error.name === 'NotAllowedError' ? t('通行密钥验证已取消或超时。') : (error.message || t('验证失败或已过期，请重试。')));
      } finally {
        busy = false;
        if (deny) deny.disabled = false;
        Object.values(tabs).forEach(btn => { btn.disabled = false; });
        approve.disabled = !available.length;
        approve.textContent = approve.dataset.defaultLabel;
      }
    }

    form.addEventListener('submit', event => {
      if (event.submitter?.value === 'deny') return;
      event.preventDefault();
      if (!available.length || busy) return;
      finish(activeMethod);
    });
  }

  window.OAuthApproval = { attach };
  document.querySelectorAll('form[data-oauth-approval]').forEach(form => attach(form, {
    required: form.dataset.required === 'true', methods: (form.dataset.methods || '').split(' '),
  }));
})();
