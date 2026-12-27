/**
 * OAuth 授权确认页逻辑（独立小页面，不依赖 app.js）
 *
 * 加载实际权限与验证方式；批准后跳回客户端。
 */
(function () {
  'use strict';

  var qs = new URLSearchParams(location.search);
  var loadingEl = document.getElementById('ocLoading');
  var formEl = document.getElementById('ocForm');
  var errorEl = document.getElementById('ocError');
  var appNameEl = document.getElementById('ocAppName');
  var thirdPartyNoticeEl = document.getElementById('ocThirdPartyNotice');
  var scopeListEl = document.getElementById('ocScopeList');
  var hiddenWrap = document.getElementById('ocHiddenFields');

  // scope 标识 → i18n key（catalog 以中文原文为键，en.json 提供真翻译）
  var SCOPE_I18N_KEYS = {
    'events:report': t('客户端事件上报'),
    'gateway:invoke': t('模型网关调用'),
    'console:read': t('控制台只读'),
    'console:write': t('控制台修改'),
    'keys:manage': t('管理 API Key'),
    'providers:manage': t('管理供应商与模型'),
    'authorizations:manage': t('管理应用授权'),
    'admin:manage': t('管理员操作'),
    'connector:manage': t('本机远程连接')
  };

  function t(key) {
    return window.I18N ? I18N.t(key) : key;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function showError(msgKey) {
    loadingEl.hidden = true;
    formEl.hidden = true;
    errorEl.textContent = t(msgKey);
    errorEl.classList.add('show');
  }

  // 把授权请求原参数回填为表单隐藏域，approve 端点据此二次校验并落库
  function fillHiddenFields(csrfToken) {
    ['client_id', 'redirect_uri', 'response_type', 'state', 'scope', 'code_challenge', 'code_challenge_method', 'device_name', 'device_id', '_csrf'].forEach(function (key) {
      var value = key === '_csrf' ? csrfToken : qs.get(key);
      if (value == null) return;
      var input = document.createElement('input');
      input.type = 'hidden';
      input.name = key;
      input.value = value;
      hiddenWrap.append(input);
    });
  }

  function scopeCheckIcon() {
    return window.FluentIcons ? FluentIcons.svg('checkmark-16-regular', 13) : '';
  }

  function renderScopes(scopes) {
    var html = '';
    (scopes || []).forEach(function (s) {
      var labelKey = SCOPE_I18N_KEYS[s];
      html += '<li class="oc-scope-item">'
        + '<span class="oc-scope-item__icon" aria-hidden="true">' + scopeCheckIcon() + '</span>'
        + '<span class="oc-scope-item__title">' + esc(t(labelKey || s)) + '</span>'
        + '<code class="oc-scope-item__code">' + esc(s) + '</code>'
        + '</li>';
    });
    scopeListEl.innerHTML = html || '<li class="oc-scope-item">-</li>';
  }

  function init() {
    fetch('/oauth/authorize/info?' + qs.toString(), { credentials: 'same-origin' })
      .then(function (r) {
        if (r.status === 401) {
          showError(t('请先登录后再进行授权。'));
          return null;
        }
        if (!r.ok) throw new Error('info failed');
        return r.json();
      })
      .then(function (info) {
        if (!info) return;
        loadingEl.hidden = true;
        formEl.hidden = false;
        window.OAuthClientIcon.use(document.getElementById('ocAppIcon'), info.client?.logo_uri);
        appNameEl.textContent = info.client && info.client.name ? info.client.name : (info.client && info.client.id) || '-';
        if (thirdPartyNoticeEl && info.client && info.client.first_party !== true) {
          thirdPartyNoticeEl.hidden = false;
          thirdPartyNoticeEl.textContent = t('这是第三方应用。请确认你信任该应用及其回调地址后再授权。');
        }
        renderScopes(info.scopes);
        fillHiddenFields(info.csrfToken);
        window.OAuthApproval.attach(formEl, info.stepUp);
        applyI18nToDynamicParts();
      })
      .catch(function () {
        showError(t('加载失败'));
      });
  }

  // 动态渲染的部分（scope 行）需在 catalog 就绪/切换后重翻
  var lastScopes = [];
  function applyI18nToDynamicParts() {
    renderScopes(lastScopes);
  }

  var origRenderScopes = renderScopes;
  renderScopes = function (scopes) {
    lastScopes = scopes || lastScopes;
    origRenderScopes(lastScopes);
  };

  document.addEventListener('i18n:ready', applyI18nToDynamicParts);
  if (window.I18N && window.I18N.catalog && window.I18N.catalog.__loaded) init();
  else document.addEventListener('i18n:ready', init, { once: true });
})();
