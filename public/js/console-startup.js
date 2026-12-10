/* Critical bootstrap shared by /console and /admin. No vendor dependencies. */
(() => {
  'use strict';
  const root = document.documentElement;
  root.dataset.consoleBoot = 'loading';
  // Respond to back/forward cache restores without showing a second skeleton.
  window.addEventListener('pageshow', event => {
    if (event.persisted && root.dataset.consoleBoot === 'ready') window.dispatchEvent(new Event('crewrouter:page'));
  });
  let signedIn;
  let chart;
  function user() {
    // Start the same authenticated read early; never cache credentials or the response body across pages.
    signedIn ||= fetch('/auth/me', { credentials: 'same-origin', cache: 'no-store' }).catch(error => {
      signedIn = null;
      throw error;
    });
    return signedIn.then(response => response.clone());
  }
  user().catch(() => {});
  function updateAvatar(userInfo) {
    const image = document.getElementById('userAvatar');
    const initial = document.getElementById('userAvatarInitial');
    if (!image || !initial) return;
    const source = typeof userInfo?.avatar === 'string' ? userInfo.avatar : '';
    initial.textContent = (userInfo?.username || '?').trim().charAt(0).toUpperCase() || '?';
    const update = loaded => {
      image.hidden = !loaded;
      initial.hidden = loaded;
      window.syncMobileSidebarUserInfo?.();
    };
    image.onload = () => update(true);
    image.onerror = () => update(false);
    if (source && image.getAttribute('src') === source && image.complete && image.naturalWidth) { update(true); return; }
    update(false);
    if (source) image.src = source;
    else image.removeAttribute('src');
  }
  function loadChart() {
    if (window.Chart) return Promise.resolve(window.Chart);
    chart ||= new Promise(resolve => {
      const script = document.createElement('script');
      script.src = '/vendor/chart-4.4.1/chart.umd.js';
      script.onload = () => resolve(window.Chart);
      script.onerror = () => { chart = null; script.remove(); resolve(undefined); };
      document.head.append(script);
    });
    return chart;
  }
  let revealQueued = false;
  function ready() {
    if (root.dataset.consoleBoot === 'ready' || revealQueued) return;
    revealQueued = true;
    // Inline navigation upgrades at DOMContentLoaded; the Liquid skin queues
    // its initial activation from the same event. Do not reveal a partial shell.
    const reveal = () => requestAnimationFrame(() => {
      clearTimeout(fallback);
      root.dataset.consoleBoot = 'ready';
      document.querySelector('.cr-console-loading')?.remove();
      window.dispatchEvent(new Event('crewrouter:page'));
    });
    const afterDom = () => {
      let timer;
      const finish = () => {
        clearTimeout(timer);
        document.removeEventListener('crewrouter:skin', finish);
        reveal();
      };
      if (window.CrewRouterThemes?.active || !document.querySelector('link[data-crewrouter-skin]')) { reveal(); return; }
      document.addEventListener('crewrouter:skin', finish, { once: true });
      timer = setTimeout(finish, 400);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', afterDom, { once: true });
    else setTimeout(afterDom, 0);
  }
  const fallback = setTimeout(() => {
    if (root.dataset.consoleBoot === 'loading') root.dataset.consoleBoot = 'waiting';
  }, 8000);
  window.CrewRouterConsoleBoot = Object.freeze({ user, updateAvatar, loadChart, ready });
})();
