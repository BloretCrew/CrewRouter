/* Critical bootstrap shared by /console and /admin. No vendor dependencies.
 *
 * Boot stages:
 *   1. styles     - Resolve stylesheets first; keep shell hidden from FOUC.
 *   2. shell      - Styles ready; reveal chrome and active page top-to-bottom.
 *   3. completing - App & skin ready; play top-bar completion glow & collapse.
 *   4. ready      - Remove loader chrome, settle surface, notify listeners.
 */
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

  // Wait for active head stylesheets so the shell never animates before CSS resolves.
  function waitForStyles() {
    const links = Array.from(document.head.querySelectorAll('link[rel="stylesheet"]'))
      .filter(link => !link.disabled && link.media !== 'not all');
    const pending = links.filter(link => {
      try { return !link.sheet; } catch { return false; }
    });
    if (!pending.length) {
      setProgress(0.42);
      return Promise.resolve();
    }
    let settled = 0;
    const total = pending.length;
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        setProgress(0.42);
        resolve();
      };
      const tick = () => {
        settled += 1;
        setProgress(0.12 + 0.30 * (settled / total));
        if (settled >= total) finish();
      };
      const guard = setTimeout(finish, 650);
      for (const link of pending) {
        link.addEventListener('load', tick, { once: true });
        link.addEventListener('error', tick, { once: true });
      }
    });
  }

  let shellRevealed = false;
  function enterShellStage() {
    if (shellRevealed) return;
    shellRevealed = true;
    activateInitialPage();
    if (root.dataset.consoleStage === 'styles') {
      root.dataset.consoleStage = 'shell';
    }
    root.classList.add('cr-boot-shell');
    setProgress(0.54);
  }

  function scheduleShellStage() {
    const start = () => {
      waitForStyles().then(() => {
        requestAnimationFrame(enterShellStage);
      });
    };
    if (document.readyState !== 'loading') {
      start();
      return;
    }
    document.addEventListener('DOMContentLoaded', start, { once: true });
  }
  scheduleShellStage();

  document.addEventListener('crewrouter:skin', () => {
    if (root.dataset.consoleBoot === 'loading') setProgress(0.78);
  });

  let revealQueued = false;
  function ready() {
    if (root.dataset.consoleBoot === 'ready' || revealQueued) return;
    revealQueued = true;

    const finalize = () => {
      clearTimeout(fallback);
      document.querySelector('.cr-console-loading')?.remove();
      root.dataset.consoleBoot = 'ready';
      root.dataset.consoleStage = 'ready';
      root.classList.add('cr-boot-ready');
      window.dispatchEvent(new Event('crewrouter:page'));
    };

    const playCompletion = () => requestAnimationFrame(() => {
      if (!shellRevealed) enterShellStage();
      root.dataset.consoleStage = 'completing';
      setProgress(1);
      const loader = document.querySelector('.cr-console-loading');
      if (!loader) {
        finalize();
        return;
      }
      loader.classList.add('is-completing');
      const delay = reducedMotion() ? 90 : 320;
      setTimeout(finalize, delay);
    });

    const afterDom = () => {
      let timer;
      const finish = () => {
        clearTimeout(timer);
        document.removeEventListener('crewrouter:skin', finish);
        playCompletion();
      };
      if (window.CrewRouterThemes?.active || !document.querySelector('link[data-crewrouter-skin]')) {
        playCompletion();
        return;
      }
      document.addEventListener('crewrouter:skin', finish, { once: true });
      timer = setTimeout(finish, 400);
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', afterDom, { once: true });
    else setTimeout(afterDom, 0);
  }

  const fallback = setTimeout(() => {
    if (root.dataset.consoleBoot === 'loading') {
      if (!shellRevealed) enterShellStage();
      root.dataset.consoleBoot = 'waiting';
    }
  }, 8000);

  window.CrewRouterConsoleBoot = Object.freeze({ user, updateAvatar, loadChart, ready });
})();
