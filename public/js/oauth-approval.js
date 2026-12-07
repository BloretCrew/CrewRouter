(function () {
  'use strict';

  function fromBase64url(value) {
    return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  }

  function base64url(value) {
    return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function credentialJSON(credential) {
    if (credential.toJSON) return credential.toJSON();
    const response = credential.response;
    return { id: credential.id, rawId: base64url(credential.rawId), type: credential.type,
      response: { clientDataJSON: base64url(response.clientDataJSON), authenticatorData: base64url(response.authenticatorData),
        signature: base64url(response.signature), userHandle: response.userHandle ? base64url(response.userHandle) : null },
      clientExtensionResults: credential.getClientExtensionResults() };
  }

  function attach(form, verification) {
    if (!form || !verification?.required) return;
    const box = form.querySelector('[data-oauth-verification]');
    const approve = form.querySelector('[value="approve"]');
    if (!box || !approve) return;
    const methods = verification.methods || [];
    const passkey = methods.includes('passkey') && !!window.PublicKeyCredential;
    const totp = methods.includes('totp');
    const t = text => window.I18N ? window.I18N.t(text) : text;
    const label = document.createElement('label');
    label.textContent = t('六位验证器代码');
    const input = document.createElement('input');
    input.inputMode = 'numeric';
    input.autocomplete = 'one-time-code';
    input.maxLength = 6;
    label.append(input);
    if (totp) box.append(label);
    const note = document.createElement('p');
    note.setAttribute('role', 'status');
    note.textContent = t(passkey || totp ? t('高权限授权需要完成一次安全验证。') : t('请先在账户安全中设置通行密钥或验证器。'));
    box.prepend(note);
    approve.disabled = !passkey && !totp;
    const passkeyButton = document.createElement('button');
    if (passkey && totp) {
      passkeyButton.type = 'button';
      passkeyButton.className = 'blora-button';
      passkeyButton.textContent = t('使用通行密钥并同意');
      box.append(passkeyButton);
    }

    async function finish(method) {
      const fields = Object.fromEntries(new FormData(form));
      fields.decision = 'approve';
      fields.verification_method = method;
      const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': fields._csrf || '' };
      approve.disabled = true;
      passkeyButton.disabled = true;
      try {
        const response = await fetch('/oauth/authorize/passkey', { method: 'POST', headers, body: JSON.stringify(fields) });
        if (!response.ok) throw new Error(t('无法开始验证，请重新打开授权页。'));
        const options = await response.json();
        fields.challenge = options.challenge;
        if (method === 'passkey') {
          options.challenge = fromBase64url(options.challenge);
          options.allowCredentials = (options.allowCredentials || []).map(item => ({ ...item, id: fromBase64url(item.id) }));
          fields.passkey = credentialJSON(await navigator.credentials.get({ publicKey: options }));
        } else {
          fields.totp = input.value.trim();
        }
        const approved = await fetch(form.action, { method: 'POST', headers: { ...headers, Accept: 'application/json' }, body: JSON.stringify(fields) });
        if (!approved.ok) {
          const error = await approved.json().catch(() => ({}));
          throw new Error(error.error_description || t('验证失败或已过期，请重试。'));
        }
        const data = await approved.json();
        if (data.redirect) window.location.assign(data.redirect);
        else window.location.assign('/oauth/device?approved=1');
      } catch (error) {
        note.textContent = error.name === 'NotAllowedError' ? t('通行密钥验证已取消或超时。') : error.message;
      } finally {
        approve.disabled = false;
        passkeyButton.disabled = false;
      }
    }
    passkeyButton.addEventListener('click', () => finish('passkey'));
    form.addEventListener('submit', event => {
      if (event.submitter?.value === 'deny') return;
      event.preventDefault();
      if (passkey && (!totp || !input.value.trim())) finish('passkey');
      else if (totp && /^\d{6}$/.test(input.value.trim())) finish('totp');
      else note.textContent = t('请输入六位验证器代码。');
    });
  }

  window.OAuthApproval = { attach };
  document.querySelectorAll('form[data-oauth-approval]').forEach(form => attach(form, {
    required: form.dataset.required === 'true', methods: (form.dataset.methods || '').split(' '),
  }));
})();
