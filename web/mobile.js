/* SPDX-License-Identifier: GPL-3.0-or-later */
/* Mobile-only Apple HIG / iOS Liquid Glass navigation, gestures & sheet controller.
 * Adapted from CrewRouter console.html mobile controller.
 */
(() => {
  'use strict';

  const MOBILE_MQ = '(max-width: 640px)';
  const isMobileViewport = () =>
    typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_MQ).matches;
  const prefersReducedMotion = () =>
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const mobileHaptic = () => {
    try {
      if (isMobileViewport() && typeof navigator.vibrate === 'function') {
        navigator.vibrate(6);
      }
    } catch (_) {}
  };

  const ROOT_VIEWS = new Set(['session', 'tasks', 'workspace']);
  const SUB_VIEWS = new Set(['approvals', 'timeline', 'artifacts', 'settings']);
  const VIEW_TITLES = {
    session: 'Blora',
    tasks: '任务',
    workspace: '工作区',
    approvals: '审批',
    timeline: '时间线',
    artifacts: '产物',
    settings: '设置',
    browse: '更多',
  };

  const browsePage = document.getElementById('mobile-browse-page');
  const bottomTabbar = document.getElementById('mobile-bottom-tabbar');
  const bottomTabList = bottomTabbar?.querySelector('.mobile-bottom-tabbar__list');
  const bottomTabs = [...(bottomTabbar?.querySelectorAll('.mobile-bottom-tab') || [])];
  const topbarTitle = document.getElementById('mobile-topbar-title');
  const largeTitle = document.getElementById('mobile-large-title');
  const sessionsBtn = document.getElementById('mobile-sessions-btn');
  const backBtn = document.getElementById('mobile-back-btn');
  const panelBtn = document.getElementById('mobile-panel-btn');
  const themeBtn = document.getElementById('mobile-theme-btn');
  const sessionTitleEl = document.getElementById('session-title');

  let mobileBrowseActive = false;
  let lastActiveTabIndex = 0;
  let suppressNextTabClick = false;

  const getCurrentAppView = () => {
    for (const id of ['session', 'tasks', 'approvals', 'timeline', 'artifacts', 'workspace', 'settings']) {
      const el = document.getElementById(`view-${id}`);
      if (el && !el.hidden) return id;
    }
    return 'session';
  };

  const setActiveTabIndex = (idx) => {
    const clamped = Math.max(0, Math.min(bottomTabs.length - 1, idx));
    lastActiveTabIndex = clamped;
    bottomTabList?.style.setProperty('--tab-index', String(clamped));
    bottomTabs.forEach((tab, i) => {
      const active = i === clamped;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  };

  const syncTitles = () => {
    const view = mobileBrowseActive ? 'browse' : getCurrentAppView();
    const title =
      view === 'session'
        ? (sessionTitleEl?.textContent?.trim() || 'Blora')
        : (VIEW_TITLES[view] || 'Blora');
    if (topbarTitle && topbarTitle.textContent !== title) {
      topbarTitle.textContent = title;
    }
    if (largeTitle && largeTitle.textContent !== title) {
      largeTitle.textContent = title;
    }
  };

  const syncChromeState = () => {
    const view = mobileBrowseActive ? 'browse' : getCurrentAppView();
    const isSub = !mobileBrowseActive && SUB_VIEWS.has(view);
    document.body.dataset.mobileView = view;
    document.body.dataset.mobileNavDepth = isSub ? 'sub' : 'root';

    if (backBtn) backBtn.hidden = !isSub;
    if (sessionsBtn) sessionsBtn.hidden = isSub;

    if (mobileBrowseActive || isSub) {
      setActiveTabIndex(3);
    } else if (view === 'session') {
      setActiveTabIndex(0);
    } else if (view === 'tasks') {
      setActiveTabIndex(1);
    } else if (view === 'workspace') {
      setActiveTabIndex(2);
    }
    syncTitles();
  };

  const hideAllAppViews = () => {
    for (const id of ['session', 'tasks', 'approvals', 'timeline', 'artifacts', 'workspace', 'settings']) {
      const el = document.getElementById(`view-${id}`);
      if (el) el.hidden = true;
    }
  };

  const openMobileBrowse = (fromSubpage = false, instant = false) => {
    if (!browsePage) return;
    mobileBrowseActive = true;
    document.body.dataset.mobileNavDir = instant ? 'none' : (fromSubpage ? 'pop' : 'tab');
    hideAllAppViews();
    browsePage.classList.remove('is-swipe-underlay');
    browsePage.style.transform = '';
    browsePage.style.opacity = '';
    browsePage.hidden = false;
    document.body.dataset.mobileScrolled = 'false';
    document.body.dataset.mobileTitleCollapsed = 'false';
    syncChromeState();
    syncBrowseAccount();
  };

  const activatePrimaryTab = (view) => {
    mobileBrowseActive = false;
    if (browsePage) browsePage.hidden = true;
    document.body.dataset.mobileNavDir = 'tab';
    document.body.dataset.mobileScrolled = 'false';
    document.body.dataset.mobileTitleCollapsed = 'false';
    const targetHash = view === 'session' ? '#/session' : `#/${view}`;
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    } else {
      const el = document.getElementById(`view-${view}`);
      if (el) {
        hideAllAppViews();
        el.hidden = false;
      }
    }
    syncChromeState();
  };

  const openSubView = (view) => {
    mobileBrowseActive = false;
    if (browsePage) browsePage.hidden = true;
    document.body.dataset.mobileNavDir = 'push';
    document.body.dataset.mobileScrolled = 'false';
    document.body.dataset.mobileTitleCollapsed = 'false';
    window.location.hash = `#/${view}`;
    syncChromeState();
  };

  // Observe view hidden attributes so hashchange / setView in app.js stays synced
  const viewObserver = new MutationObserver(() => {
    if (!isMobileViewport()) return;
    const anyAppVisible = ['session', 'tasks', 'approvals', 'timeline', 'artifacts', 'workspace', 'settings']
      .some((id) => {
        const el = document.getElementById(`view-${id}`);
        return el && !el.hidden;
      });
    if (anyAppVisible && mobileBrowseActive) {
      mobileBrowseActive = false;
      if (browsePage) browsePage.hidden = true;
    }
    syncChromeState();
  });

  for (const id of ['session', 'tasks', 'approvals', 'timeline', 'artifacts', 'workspace', 'settings']) {
    const el = document.getElementById(`view-${id}`);
    if (el) viewObserver.observe(el, { attributes: true, attributeFilter: ['hidden'] });
  }

  if (sessionTitleEl) {
    new MutationObserver(syncTitles).observe(sessionTitleEl, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  }

  // Bottom tab clicks & Apple HIG re-select
  bottomTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      if (suppressNextTabClick) {
        suppressNextTabClick = false;
        return;
      }
      const tabbarMinimized = document.body.dataset.mobileTabbar === 'minimized';
      if (tabbarMinimized) {
        delete document.body.dataset.mobileTabbar;
      }
      const isCurrent = tab.classList.contains('is-active');
      const page = tab.dataset.tabPage;

      if (isCurrent) {
        if (tab.dataset.tabAction === 'browse' && document.body.dataset.mobileNavDepth === 'sub') {
          openMobileBrowse(true);
        } else if (!tabbarMinimized) {
          const activeEl = mobileBrowseActive
            ? browsePage
            : document.getElementById(
                getCurrentAppView() === 'session' ? 'thread' : `view-${getCurrentAppView()}`
              );
          activeEl?.scrollTo({
            top: 0,
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          });
        }
        return;
      }

      mobileHaptic();
      if (page) {
        activatePrimaryTab(page);
      } else if (tab.dataset.tabAction === 'browse') {
        openMobileBrowse(false);
      }
    });
  });

  // Pointer-drag scrubbing across the floating glass tabbar
  if (bottomTabList && bottomTabs.length) {
    let dragging = false;
    let moved = false;
    let startX = 0;

    bottomTabList.addEventListener('pointerdown', (e) => {
      if (!isMobileViewport() || document.body.dataset.mobileTabbar === 'minimized') return;
      dragging = true;
      moved = false;
      startX = e.clientX;
      bottomTabList.classList.add('is-scrubbing');
      try {
        bottomTabList.setPointerCapture(e.pointerId);
      } catch (_) {}
    });

    bottomTabList.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      if (Math.abs(e.clientX - startX) > 6) moved = true;
      if (!moved) return;
      const rect = bottomTabList.getBoundingClientRect();
      if (!rect.width) return;
      const rel = Math.max(0, Math.min(0.999, (e.clientX - rect.left) / rect.width));
      const scrubIndex = rel * bottomTabs.length - 0.5;
      bottomTabList.style.setProperty(
        '--tab-index',
        String(Math.max(0, Math.min(bottomTabs.length - 1, scrubIndex)))
      );
    });

    const endScrub = (e) => {
      if (!dragging) return;
      dragging = false;
      bottomTabList.classList.remove('is-scrubbing');
      if (moved) {
        const rect = bottomTabList.getBoundingClientRect();
        const rel = rect.width ? Math.max(0, Math.min(0.999, (e.clientX - rect.left) / rect.width)) : 0;
        const targetIdx = Math.max(0, Math.min(bottomTabs.length - 1, Math.floor(rel * bottomTabs.length)));
        const targetTab = bottomTabs[targetIdx];
        suppressNextTabClick = true;
        if (!targetTab?.classList.contains('is-active')) mobileHaptic();
        if (targetTab?.dataset.tabPage) {
          activatePrimaryTab(targetTab.dataset.tabPage);
        } else if (targetTab?.dataset.tabAction === 'browse') {
          openMobileBrowse(false);
        }
      }
      try {
        bottomTabList.releasePointerCapture(e.pointerId);
      } catch (_) {}
    };

    bottomTabList.addEventListener('pointerup', endScrub);
    bottomTabList.addEventListener('pointercancel', endScrub);
  }

  // Topbar buttons
  sessionsBtn?.addEventListener('click', () => {
    const layout = document.querySelector('blora-sidebar-layout');
    const toggle = layout?.shadowRoot?.querySelector('.blora-sidebar-layout__toggle') ||
      document.querySelector('.blora-sidebar-layout__toggle');
    if (toggle) {
      toggle.click();
    } else if (layout) {
      if (layout.hasAttribute('data-open')) {
        layout.removeAttribute('data-open');
      } else {
        layout.setAttribute('data-open', '');
      }
    }
  });

  backBtn?.addEventListener('click', () => {
    openMobileBrowse(true);
  });

  panelBtn?.addEventListener('click', () => {
    document.getElementById('toggle-right-panel')?.click();
  });

  themeBtn?.addEventListener('click', () => {
    const r = document.documentElement;
    const current = r.getAttribute('data-blora-color-scheme') === 'dark' ? 'dark' : 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    r.setAttribute('data-blora-color-scheme', next);
    r.style.colorScheme = next;
    try {
      localStorage.setItem('blora-color-scheme', next);
    } catch (_) {}
    mobileHaptic();
  });

  // Close sidebar drawer automatically when a session or rail link is tapped on mobile
  const sidebar = document.querySelector('#session-nav')?.closest('aside');
  sidebar?.addEventListener('click', (event) => {
    if (!event.target.closest('a, #new-session, #list-back')) return;
    const toggle = document.querySelector('.blora-sidebar-layout__toggle[aria-expanded="true"]');
    toggle?.click();
  });

  // Browse page rows & account sync
  const syncBrowseAccount = () => {
    const userEl = document.getElementById('passport-user');
    const loginEl = document.getElementById('passport-login');
    const logoutEl = document.getElementById('passport-logout');
    const mUser = document.getElementById('mobile-browse-user');
    const mSub = document.getElementById('mobile-browse-sub');
    const mAvatar = document.getElementById('mobile-browse-avatar');
    const mAuth = document.getElementById('mobile-browse-auth-btn');

    const loggedIn = userEl && !userEl.hidden && userEl.textContent.trim();
    if (loggedIn) {
      const name = userEl.textContent.trim();
      if (mUser) mUser.textContent = name;
      if (mSub) mSub.textContent = 'Bloret PassPort 已连接';
      if (mAvatar) mAvatar.textContent = name.slice(0, 2).toUpperCase();
      if (mAuth) {
        mAuth.textContent = '退出';
        mAuth.onclick = () => logoutEl?.click();
      }
    } else {
      if (mUser) mUser.textContent = 'Blora 本地工作台';
      if (mSub) mSub.textContent = '未连接 PassPort';
      if (mAvatar) mAvatar.innerHTML = '<img src="/brand/avatar.jpg" alt="">';
      if (mAuth) {
        mAuth.textContent = '登录';
        mAuth.onclick = () => {
          window.location.hash = '#/onboarding';
          loginEl?.click();
        };
      }
    }
  };

  browsePage?.addEventListener('click', (e) => {
    const row = e.target.closest('.mobile-browse-row');
    if (!row) return;
    mobileHaptic();
    const view = row.dataset.browseView;
    const action = row.dataset.browseAction;
    const wb = row.dataset.browseWorkbench;
    if (view) {
      openSubView(view);
      return;
    }
    if (action === 'sessions') {
      sessionsBtn?.click();
    } else if (action === 'right-panel') {
      document.getElementById('toggle-right-panel')?.click();
    } else if (action === 'onboarding') {
      window.location.hash = '#/onboarding';
    } else if (wb) {
      document.querySelector(`[data-workbench="${wb}"]`)?.click();
    }
  });

  // Scroll tracking: collapse large title, show topbar blur, minimize tabbar on scroll down
  let lastScrollTop = 0;
  const handleScroll = (target) => {
    if (!isMobileViewport() || !target) return;
    const st = target.scrollTop || 0;
    document.body.dataset.mobileScrolled = st > 8 ? 'true' : 'false';
    document.body.dataset.mobileTitleCollapsed = st > 24 ? 'true' : 'false';

    if (st > 48 && st > lastScrollTop + 6) {
      document.body.dataset.mobileTabbar = 'minimized';
    } else if (st < lastScrollTop - 6 || st <= 16) {
      delete document.body.dataset.mobileTabbar;
    }
    lastScrollTop = st;
  };

  for (const id of ['thread', 'view-tasks', 'view-approvals', 'view-timeline', 'view-artifacts', 'view-workspace', 'view-settings', 'mobile-browse-page']) {
    const el = document.getElementById(id);
    el?.addEventListener('scroll', () => handleScroll(el), { passive: true });
  }

  // Hide bottom tabbar when typing in composer so mobile keyboard never collides
  const promptEl = document.getElementById('prompt');
  promptEl?.addEventListener('focus', () => {
    if (isMobileViewport()) {
      document.body.dataset.mobileComposerFocused = 'true';
    }
  });
  promptEl?.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== promptEl) {
        delete document.body.dataset.mobileComposerFocused;
      }
    }, 120);
  });

  // Interactive Left-Edge Swipe-Back Gesture for sub-pages
  (() => {
    let activeSwipe = false;
    let decided = false;
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let lastDx = 0;
    let activePage = null;

    const resetSwipe = () => {
      if (activePage) {
        activePage.classList.remove('is-swipe-top');
        activePage.style.transition = '';
        activePage.style.transform = '';
      }
      if (browsePage) {
        browsePage.classList.remove('is-swipe-underlay');
        browsePage.style.transition = '';
        browsePage.style.transform = '';
        browsePage.style.opacity = '';
        if (!mobileBrowseActive) browsePage.hidden = true;
      }
      activePage = null;
      activeSwipe = false;
      decided = false;
      lastDx = 0;
    };

    document.addEventListener(
      'touchstart',
      (e) => {
        if (!isMobileViewport() || e.touches.length !== 1) return;
        if (document.body.dataset.mobileNavDepth !== 'sub') return;
        if (document.querySelector('dialog[open], .ba-window-layer--active')) return;
        const rp = document.getElementById('right-panel');
        if (rp && !rp.hidden) return;
        const touch = e.touches[0];
        if (touch.clientX > 32) return;
        const view = getCurrentAppView();
        if (!SUB_VIEWS.has(view)) return;
        activePage = document.getElementById(`view-${view}`);
        if (!activePage) return;
        activeSwipe = true;
        decided = false;
        startX = touch.clientX;
        startY = touch.clientY;
        startTime = performance.now();
        lastDx = 0;
      },
      { passive: true }
    );

    document.addEventListener(
      'touchmove',
      (e) => {
        if (!activeSwipe || !activePage || e.touches.length !== 1) return;
        const touch = e.touches[0];
        const dx = touch.clientX - startX;
        const dy = touch.clientY - startY;

        if (!decided) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          if (Math.abs(dy) > Math.abs(dx) || dx <= 0) {
            activeSwipe = false;
            activePage = null;
            return;
          }
          decided = true;
          activePage.classList.add('is-swipe-top');
          activePage.style.transition = 'none';
          if (browsePage) {
            browsePage.hidden = false;
            browsePage.classList.add('is-swipe-underlay');
            browsePage.style.transition = 'none';
          }
        }

        lastDx = Math.max(0, dx);
        const vw = window.innerWidth || 390;
        const progress = Math.min(1, lastDx / vw);
        activePage.style.transform = `translate3d(${lastDx}px, 0, 0)`;
        if (browsePage) {
          browsePage.style.transform = `translate3d(${-26 + progress * 26}%, 0, 0)`;
          browsePage.style.opacity = String(0.72 + progress * 0.28);
        }
        if (e.cancelable) e.preventDefault();
      },
      { passive: false }
    );

    const finishSwipe = () => {
      if (!activeSwipe || !activePage) return;
      if (!decided) {
        activeSwipe = false;
        activePage = null;
        return;
      }
      const vw = window.innerWidth || 390;
      const elapsed = Math.max(1, performance.now() - startTime);
      const velocityX = lastDx / elapsed;
      const shouldPop = lastDx > vw * 0.28 || (lastDx > 48 && velocityX > 0.35);

      activePage.style.transition = 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
      if (browsePage) {
        browsePage.style.transition =
          'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.22s ease';
      }

      if (shouldPop) {
        activePage.style.transform = `translate3d(${vw}px, 0, 0)`;
        if (browsePage) {
          browsePage.style.transform = 'translate3d(0, 0, 0)';
          browsePage.style.opacity = '1';
        }
        setTimeout(() => {
          resetSwipe();
          openMobileBrowse(true, true);
        }, 210);
      } else {
        activePage.style.transform = 'translate3d(0, 0, 0)';
        if (browsePage) {
          browsePage.style.transform = 'translate3d(-26%, 0, 0)';
          browsePage.style.opacity = '0.72';
        }
        setTimeout(resetSwipe, 210);
      }
    };

    document.addEventListener('touchend', finishSwipe, { passive: true });
    document.addEventListener('touchcancel', finishSwipe, { passive: true });
  })();

  // Swipe-down to dismiss bottom floating sheets (right panel & workbench windows)
  (() => {
    let sheet = null;
    let startY = 0;
    let dy = 0;
    let onClose = null;

    document.addEventListener(
      'touchstart',
      (e) => {
        if (!isMobileViewport() || e.touches.length !== 1) return;
        const rpHead = e.target.closest('.ba-right-panel__head');
        const winHead = e.target.closest('.ba-window__header');
        const dialogEl = e.target.closest('dialog.ba-dialog');
        if (rpHead) {
          sheet = document.getElementById('right-panel');
          onClose = () => document.getElementById('close-right-panel')?.click();
        } else if (winHead) {
          sheet = winHead.closest('.ba-window');
          onClose = () => sheet?.querySelector('.ba-traffic-dot[data-tl="close"]')?.click();
        } else if (dialogEl && e.touches[0].clientY - dialogEl.getBoundingClientRect().top < 56) {
          sheet = dialogEl;
          onClose = () => dialogEl.close?.();
        } else {
          return;
        }
        if (!sheet) return;
        startY = e.touches[0].clientY;
        dy = 0;
      },
      { passive: true }
    );

    document.addEventListener(
      'touchmove',
      (e) => {
        if (!sheet || e.touches.length !== 1) return;
        dy = Math.max(0, e.touches[0].clientY - startY);
        if (dy > 6) {
          sheet.style.transition = 'none';
          sheet.style.transform = `translate3d(0, ${dy}px, 0)`;
        }
      },
      { passive: true }
    );

    const endSheet = () => {
      if (!sheet) return;
      const target = sheet;
      const closeFn = onClose;
      sheet = null;
      onClose = null;
      target.style.transition = '';
      if (dy > 90) {
        target.style.transform = '';
        closeFn?.();
      } else {
        target.style.transform = '';
      }
      dy = 0;
    };

    document.addEventListener('touchend', endSheet, { passive: true });
    document.addEventListener('touchcancel', endSheet, { passive: true });
  })();

  // Initialize on load and viewport resize
  syncChromeState();
  syncBrowseAccount();
  window.addEventListener('resize', () => {
    if (!isMobileViewport() && mobileBrowseActive) {
      mobileBrowseActive = false;
      if (browsePage) browsePage.hidden = true;
      activatePrimaryTab(getCurrentAppView());
    }
  });
})();
