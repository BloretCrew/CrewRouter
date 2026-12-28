(function () {
  'use strict';

  // createBridge 必须是完全自包含的函数（不引用外部闭包），
  // 以便既在当前执行世界直接运行，也能通过 <script> 标签注入页面主 world。
  function createBridge() {
    if (window.crewrouterDesktop && typeof window.crewrouterDesktop.getStatus === 'function') {
      return;
    }
    var bridgePort = '__CR_BRIDGE_PORT__';
    var rpcEndpoint = 'http://127.0.0.1:' + bridgePort + '/rpc';

    function isLauncherLocation() {
      try {
        var loc = window.location;
        var isTauriOrigin = loc.protocol === 'tauri:' || loc.hostname === 'tauri.localhost';
        return Boolean(isTauriOrigin && (loc.pathname === '/' || /\/index\.html$/.test(loc.pathname)));
      } catch (_e) {
        return false;
      }
    }

    function toError(err) {
      if (err instanceof Error) return err;
      var message = err && typeof err.message === 'string' ? err.message : String(err);
      return new Error(message);
    }

    async function postRpc(channel, args) {
      var response;
      try {
        response = await window.fetch(rpcEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ channel: channel, args: args || [] })
        });
      } catch (err) {
        throw new Error('桌面桥连接失败：' + ((err && err.message) || String(err)));
      }
      var body = null;
      try { body = await response.json(); } catch (_e) {}
      if (body && body.ok) return body.value;
      throw new Error((body && body.error) || ('桌面桥请求失败（HTTP ' + response.status + '）'));
    }

    function invoke(channel, args) {
      var list = Array.isArray(args) ? args : [];
      if (isLauncherLocation()) {
        var tauri = window.__TAURI__;
        if (tauri && tauri.core && typeof tauri.core.invoke === 'function') {
          return Promise.resolve(tauri.core.invoke('desktop_invoke', { channel: channel, args: list })).catch(function (err) {
            throw toError(err);
          });
        }
        return postRpc(channel, list);
      }
      return postRpc(channel, list);
    }

    function onLauncherStatus(callback) {
      var disposed = false;
      var unlisten = null;
      var timer = null;
      var tries = 0;

      function attach() {
        if (disposed) return;
        var tauri = window.__TAURI__;
        if (tauri && tauri.event && typeof tauri.event.listen === 'function') {
          Promise.resolve(tauri.event.listen('desktop:status', function (event) {
            if (!disposed && event && event.payload) callback(event.payload);
          })).then(function (fn) {
            if (disposed) { if (typeof fn === 'function') fn(); return; }
            unlisten = fn;
          }).catch(function () {});
          return;
        }
        tries += 1;
        if (tries < 120) timer = setTimeout(attach, 50);
      }
      attach();

      invoke('desktop:get-status', []).then(function (snapshot) {
        if (!disposed && snapshot) callback(snapshot);
      }).catch(function () {});

      return function () {
        disposed = true;
        if (timer) clearTimeout(timer);
        if (typeof unlisten === 'function') unlisten();
      };
    }

    function onRemoteStatus(callback) {
      var disposed = false;
      var lastJson = null;
      var inflight = false;

      async function poll() {
        if (disposed || inflight || (document && document.hidden)) return;
        inflight = true;
        try {
          var snapshot = await postRpc('desktop:get-status', []);
          var key = JSON.stringify(snapshot);
          if (!disposed && key !== lastJson) {
            lastJson = key;
            callback(snapshot);
          }
        } catch (_e) {
          // 网络暂不可达时静默，下次轮询重试
        } finally {
          inflight = false;
        }
      }

      poll();
      var timer = setInterval(poll, 1200);
      function onVisibility() {
        if (!document.hidden) poll();
      }
      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('visibilitychange', onVisibility);
      }
      return function () {
        disposed = true;
        clearInterval(timer);
        if (typeof document !== 'undefined' && document.removeEventListener) {
          document.removeEventListener('visibilitychange', onVisibility);
        }
      };
    }

    var openLauncher = function () { return invoke('desktop:open-launcher', []); };

    var api = {
      getClientConfigTarget: function (tool) { return invoke('desktop:get-client-config-target', [tool]); },
      writeClientConfig: function (request) { return invoke('desktop:write-client-config', [request]); },
      getStatus: function () { return invoke('desktop:get-status', []); },
      openLauncher: openLauncher,
      openOobe: openLauncher,
      startLocal: function (displayName) { return invoke('desktop:start-local', displayName === undefined ? [] : [displayName]); },
      connectCustomRemote: function (url) { return invoke('desktop:connect-custom-remote', [url]); },
      openOfficialLogin: function () { return invoke('desktop:open-official-login', []); },
      reopenOfficialLogin: function () { return invoke('desktop:reopen-official-login', []); },
      cancelPending: function () { return invoke('desktop:cancel-pending', []); },
      clearError: function () { return invoke('desktop:clear-error', []); },
      retry: function () { return invoke('desktop:retry', []); },
      openExternal: function (url) { return invoke('desktop:open-external', [url]); },
      listProfiles: function () { return invoke('desktop:list-profiles', []); },
      switchProfile: function (id) { return invoke('desktop:switch-profile', [id]); },
      renameProfile: function (id, name) { return invoke('desktop:rename-profile', [id, name]); },
      deleteProfile: function (id) { return invoke('desktop:delete-profile', [id]); },
      getDesktopSettings: function () { return invoke('desktop:get-settings', []); },
      saveDesktopSettings: function (settings) { return invoke('desktop:save-settings', [settings]); },
      restartLocal: function () { return invoke('desktop:restart-local', []); },
      stopLocal: function () { return invoke('desktop:stop-local', []); },
      openLogs: function () { return invoke('desktop:open-logs', []); },
      getDiagnostics: function () { return invoke('desktop:get-diagnostics', []); },
      getUpdateState: function () { return invoke('desktop:get-update-state', []); },
      setUpdateConfig: function (config) { return invoke('desktop:set-update-config', [config || {}]); },
      checkUpdate: function () { return invoke('desktop:check-update', []); },
      installUpdate: function () { return invoke('desktop:install-update', []); },
      quit: function () { return invoke('desktop:quit', []); },
      restartApp: function () { return invoke('desktop:restart-app', []); },
      confirmAction: function (options) { return invoke('desktop:confirm', [options]); },
      onStatus: function (callback) {
        if (typeof callback !== 'function') throw new Error('onStatus 需要回调函数');
        return isLauncherLocation() ? onLauncherStatus(callback) : onRemoteStatus(callback);
      }
    };

    try {
      Object.defineProperty(api, '__crewrouterDesktopBridge', { value: true, enumerable: false });
    } catch (_e) {}
    window.crewrouterDesktop = Object.freeze(api);
  }

  var bridgeSource = '(' + createBridge.toString() + ')();';

  function injectIntoPageWorld() {
    try {
      if (typeof document === 'undefined' || !document.documentElement) return false;
      var s = document.createElement('script');
      s.textContent = bridgeSource;
      (document.head || document.documentElement).appendChild(s);
      s.remove();
      return true;
    } catch (_e) {
      return false;
    }
  }

  // 1) 当前初始化世界直接执行（若本就在主 world 则立即生效）。
  try { createBridge(); } catch (e) { try { window.__crBridgeInitError = String((e && (e.stack || e.message)) || e); } catch (_e2) {} }

  // 2) 页面主 world 通过 script 标签执行（覆盖 isolated world 情况）。
  if (!injectIntoPageWorld() && typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('DOMContentLoaded', function () {
      injectIntoPageWorld();
    }, { once: true });
  }
})();
