(function () {
  'use strict';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  async function csrfHeaders(extra) {
    var headers = Object.assign({}, extra || {});
    try {
      var res = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      var data = res.ok ? await res.json() : {};
      if (data.token) headers['X-CSRF-Token'] = data.token;
    } catch (_) {}
    return headers;
  }

  function keyOptions(keys, selectedId) {
    return (keys || []).map(function (key) {
      var ok = key.enabled && (!key.expiresAt || new Date(key.expiresAt).getTime() > Date.now())
        && Array.isArray(key.permissions) && key.permissions.indexOf('gateway.chat') >= 0;
      if (!ok) return '';
      var selected = Number(selectedId) === Number(key.id) ? ' selected' : '';
      return '<option value="' + key.id + '"' + selected + '>' + esc(key.name || ('Key #' + key.id)) + '（#' + key.id + '）</option>';
    }).join('');
  }

  async function loadCard() {
    var card = document.getElementById('githubActionsBindingsCard');
    if (!card || card.dataset.loaded === '1') return;
    card.dataset.loaded = '1';
    var listEl = document.getElementById('ghActionsBindingList');
    var statusEl = document.getElementById('ghActionsBindingStatus');
    try {
      var res = await fetch('/api/user/github-actions-bindings', { credentials: 'same-origin' });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      var loginInput = document.getElementById('ghActionsBindingLogin');
      if (loginInput && data.github && data.github.login) {
        loginInput.value = data.github.login;
        loginInput.readOnly = true;
      }
      var banner = document.getElementById('ghActionsServerBanner');
      if (banner) {
        if (!data.serverEnabled) {
          banner.style.display = '';
          banner.textContent = '管理员尚未在后台开启「GitHub Actions 模型授权」，绑定暂时不会在 GitHub Actions 中生效。';
        } else {
          banner.style.display = 'none';
        }
      }
      renderBindings(data.bindings || [], data.apiKeys || [], statusEl);
    } catch (error) {
      if (listEl) listEl.innerHTML = '<li style="color:var(--muted-foreground);font-size:13px;">加载失败：' + esc(error.message) + '</li>';
    }
  }

  function renderBindings(bindings, apiKeys, statusEl) {
    var listEl = document.getElementById('ghActionsBindingList');
    if (!listEl) return;
    var form = document.getElementById('ghActionsAddBindingForm');
    if (form && apiKeys.length) {
      var select = document.getElementById('ghActionsBindingKey');
      if (select) {
        var html = keyOptions(apiKeys, select.value);
        select.innerHTML = html || '<option value="">（没有启用中的可用 Key）</option>';
      }
    }
    if (!bindings.length) {
      listEl.innerHTML = '<li style="list-style:none;color:var(--muted-foreground);font-size:13px;">尚未绑定任何 GitHub 仓库。</li>';
      return;
    }
    listEl.innerHTML = bindings.map(function (b) {
      return '<li style="list-style:none;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--border);flex-wrap:wrap;">'
        + '<div><strong>' + esc(b.repository) + '</strong>'
        + '<div style="font-size:12px;color:var(--muted-foreground);margin-top:4px;">@' + esc(b.githubLogin || b.githubActorId) + ' · Key #' + esc(b.apiKeyId) + ' ' + esc(b.keyName) + ' · ' + esc(b.workflowPath) + '</div></div>'
        + '<button type="button" class="blora-button" data-variant="outline" data-size="sm" data-gh-unbind="' + b.id + '">解除绑定</button>'
        + '</li>';
    }).join('');
    if (statusEl) statusEl.textContent = '';
  }

  async function onSubmit(event) {
    event.preventDefault();
    var statusEl = document.getElementById('ghActionsBindingStatus');
    var body = {
      repository: (document.getElementById('ghActionsBindingRepo')?.value || '').trim(),
      githubUsername: (document.getElementById('ghActionsBindingLogin')?.value || '').trim(),
      apiKeyId: Number(document.getElementById('ghActionsBindingKey')?.value || 0),
    };
    try {
      var res = await fetch('/api/user/github-actions-bindings', {
        method: 'POST', credentials: 'same-origin',
        headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      var repoInput = document.getElementById('ghActionsBindingRepo');
      if (repoInput) repoInput.value = '';
      var card = document.getElementById('githubActionsBindingsCard');
      if (card) card.dataset.loaded = '';
      await loadCard();
      if (statusEl) statusEl.textContent = '已保存绑定。';
    } catch (error) {
      if (statusEl) statusEl.textContent = error.message || '保存失败';
    }
  }

  document.addEventListener('click', async function (event) {
    var btn = event.target.closest && event.target.closest('[data-gh-unbind]');
    if (!btn) return;
    btn.disabled = true;
    try {
      var res = await fetch('/api/user/github-actions-bindings/' + encodeURIComponent(btn.getAttribute('data-gh-unbind')), {
        method: 'DELETE', credentials: 'same-origin', headers: await csrfHeaders(),
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(data.error || '删除失败');
      var card = document.getElementById('githubActionsBindingsCard');
      if (card) card.dataset.loaded = '';
      await loadCard();
    } catch (error) {
      btn.disabled = false;
      var statusEl = document.getElementById('ghActionsBindingStatus');
      if (statusEl) statusEl.textContent = error.message || '删除失败';
    }
  });

  document.addEventListener('DOMContentLoaded', function () {
    var form = document.getElementById('ghActionsAddBindingForm');
    if (form) form.addEventListener('submit', onSubmit);
    document.querySelectorAll('[data-settings-category="security"]').forEach(function (btn) {
      btn.addEventListener('click', function () { loadCard(); });
    });
    if (new URLSearchParams(window.location.search).get('settings') === 'security') loadCard();
  });
})();
