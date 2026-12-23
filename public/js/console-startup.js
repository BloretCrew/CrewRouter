/* Critical bootstrap shared by /console and /admin. No vendor dependencies. */
(() => {
  'use strict';
  const root = document.documentElement;
  root.dataset.consoleBoot = 'loading';
  root.dataset.consoleStage = 'styles';
  let progress = 0.12;
  const setProgress = value => {
    progress = Math.max(progress, Math.min(1, value));
    root.style.setProperty('--cr-boot-progress', String(progress));
  };
  setProgress(0.12);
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

  /* ---------- Progressive shell/content reveal ---------- */
  const PAGE_ALIASES = {
    dashboard: 'modelLibrary',
    home: 'modelLibrary',
    myProviders: 'myUpstream',
    myTeamModels: 'myUpstream',
    adminDashboard: 'adminStats',
    adminUserGroups: 'adminTeams'
  };
  const reducedMotion = () => root.dataset.reduceMotion === 'true'
    || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  function cssEscape(value) {
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(value)
      : String(value).replace(/["\\]/g, '\\$&');
  }
  function syncInitialTitle(page) {
    const navItem = document.querySelector(`.nav-item[data-page="${cssEscape(page)}"]`);
    const label = navItem?.querySelector('[data-i18n]')?.textContent?.trim() || navItem?.textContent?.trim();
    if (!label) return;
    const titleEl = document.getElementById('pageTitle');
    if (titleEl && titleEl.textContent.trim() !== label) titleEl.textContent = label;
    const mobileTitle = document.getElementById('mobilePageTitle');
    if (mobileTitle && mobileTitle.textContent.trim() !== label) mobileTitle.textContent = label;
  }
  function resolveInitialPage() {
    const isAdmin = document.body?.classList.contains('blora-admin-page');
    const params = new URLSearchParams(location.search);
    if (params.has('adminSettings')) return 'adminSettings';
    if (params.has('settings')) return 'settings';
    const raw = String(location.hash || '').replace(/^#/, '').split('/')[0];
    return PAGE_ALIASES[raw] || raw || (isAdmin ? 'adminStats' : 'modelLibrary');
  }
  function activateInitialPage() {
    const isAdmin = document.body?.classList.contains('blora-admin-page');
    const defaultPage = isAdmin ? 'adminStats' : 'modelLibrary';
    const resolved = resolveInitialPage();
    let page = resolved;
    let target = document.getElementById(`${page}Page`);
    if (!target || !target.classList.contains('page')) {
      page = defaultPage;
      target = document.getElementById(`${page}Page`);
    }
    if (!target || !target.classList.contains('page')) {
      return document.querySelector('.main-content > .page.active');
    }
    if (!target.classList.contains('active')) {
      document.querySelectorAll('.main-content > .page.active').forEach(el => el.classList.remove('active'));
      target.classList.add('active');
      document.querySelectorAll('.nav-item.active').forEach(el => el.classList.remove('active'));
      document.querySelector(`.nav-item[data-page="${cssEscape(page)}"]`)?.classList.add('active');
      syncInitialTitle(page);
    }
    return target;
  }
  function onDomReady() {
    if (root.classList.contains('cr-boot-shell')) return;
    root.dataset.consoleStage = 'shell';
    root.classList.add('cr-boot-shell');
    setProgress(0.45);
    activateInitialPage();
  }
  // Start as soon as the DOM is parsed, before deferred application scripts run,
  // so styles resolve first and the real shell/pages can animate in top-to-bottom.
  const scheduleDomReady = () => {
    if (document.readyState !== 'loading') { onDomReady(); return; }
    document.addEventListener('readystatechange', () => {
      if (document.readyState !== 'loading') onDomReady();
    }, { once: true });
    document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
  };
  scheduleDomReady();
  document.addEventListener('crewrouter:skin', () => setProgress(0.72));
  let revealQueued = false;
  function ready() {
    if (root.dataset.consoleBoot === 'ready' || revealQueued) return;
    revealQueued = true;
    // Inline navigation upgrades at DOMContentLoaded; the Liquid skin queues
    // its initial activation from the same event. Do not reveal a partial shell.
    const reveal = () => requestAnimationFrame(() => {
      clearTimeout(fallback);
      root.dataset.consoleBoot = 'ready';
      root.dataset.consoleStage = 'ready';
      root.classList.add('cr-boot-ready');
      setProgress(1);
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
