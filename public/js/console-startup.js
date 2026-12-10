/* Critical bootstrap shared by /console and /admin. No vendor dependencies. */
(() => {
  'use strict';
  const root = document.documentElement;
  root.dataset.consoleBoot = 'loading';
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
  function ready() {
    if (root.dataset.consoleBoot === 'ready') return;
    root.dataset.consoleBoot = 'ready';
  }
  const fallback = setTimeout(() => {
    if (root.dataset.consoleBoot === 'loading') root.dataset.consoleBoot = 'waiting';
  }, 8000);
  window.CrewRouterConsoleBoot = Object.freeze({ user, updateAvatar, loadChart, ready() { clearTimeout(fallback); ready(); } });
})();
