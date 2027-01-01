/* CrewRouter 统一单壳导航控制器
 *
 * 统一两端原有的 initializeSidebarNavigation 行为：
 *   - 隐藏的数据源 .sidebar-nav 渲染为 Blora .business-sidebar-navigation（桌面与移动抽屉共用结构）
 *   - 移动端底部悬浮 Tab、更多浏览页、返回层级、左侧滑返回、大标题同步
 *   - 管理员跨作用域切换（管理后台 <-> 用户控制台）不离开当前页面（SPA 内切换）
 *
 * 设计约束：每次作用域切换重建 DOM 内部组件，但全局 touch/scroll/resize 监听只注册一次，
 * 通过 CrewShell 动态解析当前作用域 DOM 与控制器，避免闭包持有已摘除节点。
 */
(function () {
  'use strict';
  if (window.CrewShellNav) return;

  const GROUPS = {
    personal: [
      { title: '常用功能', keys: ['shortcuts', 'sessions', 'bloraAgent', 'myUpstream', 'balance', 'leaderboard'] },
      { title: '工作与记录', keys: ['projectWork', 'auditLogs', 'prompts'] },
      { title: '偏好与管理', keys: ['policyCenter', 'settings', 'adminLink'] },
    ],
    team: [
      { title: '核心运营', keys: ['adminStats', 'adminGateway', 'adminUsers', 'adminPolicies', 'adminErrorLogs', 'adminAuditLogs'] },
      { title: '模型与扩展', keys: ['adminModelLibrary', 'adminPrompts', 'adminPlugins'] },
      { title: '系统与设置', keys: ['adminSettings'] },
    ],
  };

  let initialized = false;
  let mobileBrowseActive = false;
  let lastActiveTabIndex = 0;
  let suppressNextTabClick = false;
  let lastBrowseSignature = '';
  let syncQueued = false;

  function shell() { return window.CrewShell; }
  function scope() { return shell()?.scope || 'personal'; }
  function isTeam() { return scope() === 'team'; }
  function tr(text) { return typeof window.t === 'function' ? window.t(text) : text; }

  function sourceNav() { return document.querySelector('.sidebar-nav'); }
  function sourceItems() { return [...(sourceNav()?.querySelectorAll('.nav-item') || [])]; }
  function crossScopeTarget(item) {
    if (!item) return '';
    if (item.dataset?.crCrossScope) return item.dataset.crCrossScope;
    if (item.id === 'adminLink') return 'team';
    const oc = item.getAttribute('onclick') || '';
    if (oc.includes("location.href='/admin'") || oc.includes('location.href="/admin"')) return 'team';
    if (oc.includes("location.href='/console'") || oc.includes('location.href="/console"')) return 'personal';
    return '';
  }

  function normalizeCrossItem(item, target) {
    const cs = target || crossScopeTarget(item);
    if (!cs) return;
    item.removeAttribute('onclick');
    item.dataset.crCrossScope = cs;
    if (cs === 'team' && !item.id) item.id = 'adminLink';
  }

  function getSourceItemKey(item, idx) {
    if (item.dataset.page) return item.dataset.page;
    if (item.id) return item.id;
    const oc = item.getAttribute('onclick') || '';
    if (oc.includes('/store')) return 'external-store';
    if (oc.includes('/console') || oc.includes('/admin')) return 'external-cross';
    return `external-${idx}`;
  }

  function drawerEl() { return document.getElementById('mobileSidebarDrawer'); }
  function drawerContent() { return drawerEl()?.querySelector('.mobile-sidebar-drawer-content'); }
  function isEmbedded() { return document.documentElement.classList.contains('embedded-provider-manager'); }
  function isMobileViewport() { return window.matchMedia('(max-width: 640px)').matches && !isEmbedded(); }
  function bottomTabs() { return [...(document.querySelectorAll('#mobileBottomTabBar .mobile-bottom-tab') || [])]; }
  function primaryTabPages() { return new Set(bottomTabs().map(t => t.dataset.tabPage).filter(Boolean)); }
  function currentBrowsePage() { return document.getElementById('mobileBrowsePage'); }

  function buildBloraNav(source, label) {
    const nav = document.createElement('blora-sidebar-nav');
    nav.className = 'business-sidebar-navigation';
    nav.setAttribute('label', label);
    const items = sourceItems();
    for (const section of source.querySelectorAll('.nav-section')) {
      const group = document.createElement('blora-sidebar-nav-group');
      const heading = section.querySelector('.nav-section-title')?.textContent.trim();
      if (heading) group.setAttribute('label', heading);
      for (const item of items.filter(it => section.contains(it) && !it.dataset.crScopeHidden && it.style.display !== 'none' && !it.hidden)) {
        const link = document.createElement('blora-sidebar-nav-link');
        const value = getSourceItemKey(item, items.indexOf(item));
        link.setAttribute('label', item.textContent.trim());
        link.setAttribute('value', value);
        link.setAttribute('href', item.dataset.page ? `#${item.dataset.page}` : '#');
        group.append(link);
      }
      if (group.children.length) nav.append(group);
    }
    nav.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
    });
    nav.addEventListener('blora-change', event => {
      const value = event.detail.value;
      const all = sourceItems();
      const item = all.find((c, i) => getSourceItemKey(c, i) === value);
      if (item) {
        item.click();
        drawerEl()?.close?.();
      }
    });
    return nav;
  }

  function replaceChildrenFromHtml(selector, html) {
    if (!html) return;
    const old = document.querySelector(selector);
    if (!old) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = html.trim();
    const next = tpl.content.firstElementChild;
    if (next) old.replaceWith(next);
  }

  function prepareStaticNavSource(tplNavHtml) {
    tplNavHtml = tplNavHtml || window.__CR_SHELL_TEMPLATES__?.[scope()]?.sidebarNavHtml || '';
    let src = sourceNav();
    const tpl = document.createElement('template');
    tpl.innerHTML = (tplNavHtml || '').trim();
    const tplNav = tpl.content.querySelector('.sidebar-nav') || tpl.content.firstElementChild;
    const sectionLabelOf = node => (node?.querySelector('.nav-section-title')?.textContent || '').trim();
    if (src && tplNav) {
      const desiredPages = new Set([...tplNav.querySelectorAll('.nav-item[data-page]')].map(el => el.dataset.page));
      const desiredCrossScopes = new Set();
      [...tplNav.querySelectorAll('.nav-item')].forEach(el => {
        const cs = crossScopeTarget(el);
        if (cs) desiredCrossScopes.add(cs);
      });
      const desiredIds = new Set([...tplNav.querySelectorAll('.nav-item')]
        .filter(el => !crossScopeTarget(el))
        .map((el, i) => getSourceItemKey(el, i)));

      src.querySelectorAll('.nav-item').forEach(el => {
        const cs = crossScopeTarget(el);
        if (cs) normalizeCrossItem(el, cs);
      });

      // 跨作用域入口与 data-page 项原地保留、仅切换 crScopeHidden，避免来回切换丢失已绑定监听
      // 与 checkAdminStatus 写入的内联显隐状态；普通外链项按当前模板去留
      [...src.querySelectorAll('.nav-item')].forEach(el => {
        const cs = crossScopeTarget(el);
        if (cs) {
          if (desiredCrossScopes.has(cs)) delete el.dataset.crScopeHidden;
          else el.dataset.crScopeHidden = '1';
        } else if (el.dataset.page) {
          if (!desiredPages.has(el.dataset.page)) el.dataset.crScopeHidden = '1';
          else delete el.dataset.crScopeHidden;
        } else {
          const key = getSourceItemKey(el, [...src.querySelectorAll('.nav-item')].indexOf(el));
          if (!desiredIds.has(key)) el.remove();
        }
      });
      // 按模板顺序补齐新增项并归位到对应 section（移动已有节点保留监听器）
      const orderedSections = [];
      tplNav.querySelectorAll('.nav-section').forEach(tplSec => {
        const secLabel = sectionLabelOf(tplSec);
        let targetSec = [...src.querySelectorAll('.nav-section')].find(s => sectionLabelOf(s) === secLabel);
        if (!targetSec) {
          targetSec = document.createElement('div');
          targetSec.className = tplSec.className;
          const title = tplSec.querySelector('.nav-section-title');
          if (title) targetSec.append(title.cloneNode(true));
          src.appendChild(targetSec);
        }
        orderedSections.push(targetSec);
        for (const item of tplSec.querySelectorAll('.nav-item')) {
          const cs = crossScopeTarget(item);
          const key = getSourceItemKey(item, [...tplNav.querySelectorAll('.nav-item')].indexOf(item));
          const page = item.dataset.page;
          let match;
          if (cs) {
            match = [...src.querySelectorAll('.nav-item')].find(el => crossScopeTarget(el) === cs);
          } else if (page) {
            match = [...src.querySelectorAll(`.nav-item[data-page="${CSS.escape(page)}"]`)][0];
          } else {
            match = [...src.querySelectorAll('.nav-item:not([data-page])')].find(el => {
              const k = getSourceItemKey(el, -1);
              return k === key || (item.id && el.id === item.id);
            });
          }
          if (!match) {
            match = item.cloneNode(true);
            match.dataset.crSynthetic = '1';
            match.__crSyntheticFresh = true;
          }
          if (cs) normalizeCrossItem(match, cs);
          targetSec.appendChild(match);
        }
      });
      // 当前作用域 section 按模板顺序排在前面；其它作用域残留 section（仅含 crScopeHidden 项）排在后面
      [...new Set(orderedSections)].reverse().forEach(sec => {
        src.insertBefore(sec, src.firstChild);
      });
    }
    if (!src) return;
    src.hidden = true;
    // 接管跨作用域入口：外链 /admin、/console 改为 SPA 内切换（不写入 data-page，避免被控制器 bindEvents 当页签处理）
    src.querySelectorAll('.nav-item').forEach(item => {
      const cs = crossScopeTarget(item);
      if (cs) normalizeCrossItem(item, cs);
    });
  }

  function mountForScope(currentScope, opts = {}) {
    const tpls = window.__CR_SHELL_TEMPLATES__;
    lastBrowseSignature = '';
    mobileBrowseActive = false;

    // 注意：隐藏源 .sidebar-nav 内的 .nav-item 在首屏由控制器 bindEvents() 绑定过 click 监听，
    // 绝不能 innerHTML 重建（否则监听器全丢）。跨作用域切换时按 data-page 原地复用并仅更新缺失/跨作用域项。
    const aside = document.querySelector('.sidebar');
    const sc = tpls?.[currentScope];
    // footer 上次挂载时已被移入 .business-sidebar-host，必须先摘下再移除旧外壳，否则会被一并删除
    let footer = aside?.querySelector('.sidebar-footer') || null;
    footer?.remove();
    if (aside && sc) {
      // 移除旧的 Blora 导航外壳，保留源 nav 与 footer
      aside.querySelector('.business-sidebar-host')?.remove();
      // 替换 header（只含 logo 和徽章，无监听器）或直接更新徽章
      const oldHeader = aside.querySelector('.sidebar-header');
      if (oldHeader && sc.sidebarHeaderHtml) {
        const t = document.createElement('template');
        t.innerHTML = sc.sidebarHeaderHtml.trim();
        oldHeader.replaceWith(t.content.firstElementChild);
      }
      const srcNav = aside.querySelector('nav.sidebar-nav');
      if (srcNav) srcNav.hidden = true;
    }

    // 更换底部 Tab
    const host = document.getElementById('mobileBottomTabBar');
    if (host && sc?.bottomTabsHtml) {
      const tpl = document.createElement('template');
      tpl.innerHTML = sc.bottomTabsHtml.trim();
      host.replaceWith(tpl.content.firstElementChild);
    }

    prepareStaticNavSource(null);
    const src = sourceNav();
    if (!footer && sc?.sidebarFooterHtml) {
      const tpl = document.createElement('template');
      tpl.innerHTML = sc.sidebarFooterHtml.trim();
      footer = tpl.content.firstElementChild;
    }

    // 桌面导航（.business-sidebar-host 包裹 Blora 导航与 footer，隐藏数据源 nav 留在 aside 内）
    if (src) {
      src.hidden = true;
      const desktopHost = document.createElement('div');
      desktopHost.className = 'business-sidebar-host';
      src.after(desktopHost);
      desktopHost.append(buildBloraNav(src, tr(isTeam() ? '管理后台导航' : '主导航')));
      if (footer) desktopHost.append(footer);
    }

    // 移动抽屉
    const dc = drawerContent();
    if (dc && src) {
      dc.replaceChildren();
      const drawerHeader = document.querySelector('.sidebar .sidebar-header')?.cloneNode(true);
      if (drawerHeader) {
        drawerHeader.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
        dc.append(drawerHeader);
      }
      dc.append(buildBloraNav(src, tr(isTeam() ? '管理后台导航' : '主导航')));

      if (footer) {
        const footerClone = footer.cloneNode(true);
        const sourceAvatar = footer.querySelector('#userAvatar');
        const sourceUsername = footer.querySelector('#username');
        const mobileAvatar = footerClone.querySelector('#userAvatar');
        const mobileUsername = footerClone.querySelector('#username');
        if (mobileAvatar) { mobileAvatar.removeAttribute('id'); mobileAvatar.dataset.mobileUserAvatar = ''; }
        if (mobileUsername) { mobileUsername.removeAttribute('id'); mobileUsername.dataset.mobileUsername = ''; }
        footerClone.querySelectorAll('[id]').forEach(el => {
          const srcEl = footer.querySelector(`[id="${el.id}"]`);
          el.removeAttribute('id');
          if (srcEl?.matches('button')) el.addEventListener('click', () => srcEl.click());
        });
        dc.append(footerClone);
        const syncUserInfo = () => {
          if (!sourceUsername?.isConnected) return;
          if (sourceAvatar && mobileAvatar) {
            const avatarSrc = sourceAvatar.getAttribute('src') || '';
            if (avatarSrc && !sourceAvatar.hidden) mobileAvatar.setAttribute('src', avatarSrc);
            else mobileAvatar.removeAttribute('src');
            mobileAvatar.alt = sourceAvatar.alt;
            mobileAvatar.classList.toggle('avatar-fallback', sourceAvatar.classList.contains('avatar-fallback'));
          }
          if (sourceUsername && mobileUsername) mobileUsername.textContent = sourceUsername.textContent;
          syncTopAndBrowseProfile();
        };
        window.syncMobileSidebarUserInfo = syncUserInfo;
        syncUserInfo();
        if (sourceUsername) new MutationObserver(syncUserInfo).observe(sourceUsername, { childList: true, characterData: true, subtree: true });
      }
    }

    bindBottomTabs();
    bindTopbarChrome();
    bindCrossScopeLinks();
    // 为跨作用域切换时新增的、未经控制器 bindEvents 直接绑定的 .nav-item 兜底派发
    if (src && !src.dataset.crSyntheticDelegate) {
      src.dataset.crSyntheticDelegate = '1';
      src.addEventListener('click', (ev) => {
        const it = ev.target?.closest?.('.nav-item[data-page]');
        if (it && it.dataset.crSynthetic === '1' && window.CrewShell?.controller) {
          window.CrewShell.controller.navigateTo(it.dataset.page);
        }
      });
    }
    bindBrowsePageLogout();
    window.FluentIcons?.mount?.(document.querySelector('.sidebar'));
    window.FluentIcons?.mount?.(dc);
    syncNavigation();
    if (sourceNav() && !sourceNav().dataset.crObserved) {
      sourceNav().dataset.crObserved = '1';
      new MutationObserver(() => {
        if (window.__crSyncingNav) return;
        clearTimeout(window.__crNavSyncTimer);
        window.__crNavSyncTimer = setTimeout(() => syncNavigation(), 30);
      }).observe(sourceNav(), { subtree: true, attributes: true, childList: true, attributeFilter: ['class', 'style', 'hidden'] });
    }
    // 监听 Blora 组件内部树重建（语言切换、首次渲染等），自动补齐图标与标签样式
    document.querySelectorAll('.sidebar blora-sidebar-nav, #mobileSidebarDrawer blora-sidebar-nav').forEach(nv => {
      new MutationObserver(() => {
        if (syncQueued || window.__crSyncingNav) return;
        syncQueued = true;
        requestAnimationFrame(() => { syncQueued = false; syncNavigation(); });
      }).observe(nv, { childList: true, subtree: true });
    });
    if (window.I18N) window.I18N.applyDom();
  }

  function syncTopAndBrowseProfile() {
    const sourceAvatar = document.querySelector('.sidebar-footer #userAvatar');
    const sourceUsername = document.querySelector('.sidebar-footer #username');
    const avatarSrc = sourceAvatar?.getAttribute('src') || '';
    const hasAvatar = Boolean(avatarSrc) && !sourceAvatar.hidden && !sourceAvatar.classList.contains('avatar-fallback');
    const rawUsername = (sourceUsername?.textContent || '').trim();
    const initialChar = rawUsername.charAt(0).toUpperCase();
    for (const [imgId, initId] of [['mobileTopbarAvatarImg', 'mobileTopbarAvatarInitial'], ['mobileBrowseAvatarImg', 'mobileBrowseAvatarInitial']]) {
      const imgEl = document.getElementById(imgId);
      const initialEl = document.getElementById(initId);
      if (!imgEl) continue;
      const fallbackEl = imgId === 'mobileTopbarAvatarImg'
        ? document.querySelector('#mobileTopbarAvatar .mobile-topbar-avatar__fallback')
        : document.querySelector('.mobile-browse-profile__avatar-fallback');
      if (hasAvatar) {
        imgEl.setAttribute('src', avatarSrc);
        imgEl.hidden = false;
        if (initialEl) initialEl.hidden = true;
        if (fallbackEl) fallbackEl.hidden = true;
      } else if (initialChar) {
        imgEl.removeAttribute('src');
        imgEl.hidden = true;
        if (initialEl) { initialEl.textContent = initialChar; initialEl.hidden = false; }
        if (fallbackEl) fallbackEl.hidden = true;
      } else {
        imgEl.removeAttribute('src');
        imgEl.hidden = true;
        if (initialEl) initialEl.hidden = true;
        if (fallbackEl) fallbackEl.hidden = false;
      }
    }
    const browseUsername = document.getElementById('mobileBrowseUsername');
    if (browseUsername) browseUsername.textContent = rawUsername || '—';
  }

  function setActiveTabIndex(idx) {
    const bottomTabList = document.querySelector('#mobileBottomTabBar .mobile-bottom-tabbar__list');
    if (!bottomTabList) return;
    const clamped = Math.max(0, Math.min(Math.max(0, bottomTabs().length - 1), Number(idx) || 0));
    bottomTabList.style.setProperty('--tab-index', String(clamped));
    lastActiveTabIndex = clamped;
  }

  function getTabIndexForPage(page) {
    if (mobileBrowseActive) return 3;
    const idx = bottomTabs().findIndex(t => t.dataset.tabPage === page);
    return idx >= 0 ? idx : 3;
  }

  function syncBottomTabs(selected) {
    const tabs = bottomTabs();
    if (!tabs.length) return;
    const primary = primaryTabPages();
    const activeIsPrimary = !mobileBrowseActive && primary.has(selected);
    let activeIdx = 3;
    tabs.forEach((tab, idx) => {
      const isCurrent = tab.dataset.tabPage
        ? (!mobileBrowseActive && tab.dataset.tabPage === selected)
        : (tab.dataset.tabAction === 'browse' && (mobileBrowseActive || (Boolean(selected) && !activeIsPrimary)));
      tab.classList.toggle('is-active', isCurrent);
      if (isCurrent) { tab.setAttribute('aria-current', 'page'); activeIdx = idx; }
      else tab.removeAttribute('aria-current');
    });
    setActiveTabIndex(activeIdx);
  }

  function openMobileBrowse(fromSubpage = false, instant = false) {
    const browsePage = currentBrowsePage();
    if (!browsePage || isEmbedded()) return;
    const prevIdx = lastActiveTabIndex;
    mobileBrowseActive = true;
    document.body.dataset.mobileNavDepth = 'root';
    document.body.dataset.mobileNavDir = instant ? 'none' : (fromSubpage ? 'pop' : (3 >= prevIdx ? 'forward' : 'backward'));
    document.querySelectorAll('.main-content > .page').forEach(p => p.classList.remove('active'));
    browsePage.classList.remove('is-swipe-underlay');
    browsePage.style.transform = '';
    browsePage.style.opacity = '';
    browsePage.hidden = false;
    browsePage.classList.add('active');
    const backBtn = document.getElementById('mobileBackBtn');
    if (backBtn) backBtn.hidden = true;
    const mobileTitle = document.getElementById('mobilePageTitle');
    if (mobileTitle) mobileTitle.textContent = tr('更多');
    syncBottomTabs('');
    if (window.scrollY > 0) window.scrollTo(0, 0);
  }

  function closeBrowseOverlay() {
    mobileBrowseActive = false;
    const browsePage = currentBrowsePage();
    if (browsePage) { browsePage.classList.remove('active'); browsePage.hidden = true; }
    const backBtn = document.getElementById('mobileBackBtn');
    if (backBtn) backBtn.hidden = true;
  }

  function activatePrimaryTab(page) {
    closeBrowseOverlay();
    document.body.dataset.mobileNavDir = 'none';
    const srcItem = sourceItems().find(c => c.dataset.page === page);
    if (srcItem) srcItem.click();
    else shell()?.navigatePage?.(page);
    drawerEl()?.close?.();
    if (window.scrollY > 0) window.scrollTo(0, 0);
  }

  function activateSecondaryPage(item) {
    if (!item) return;
    closeBrowseOverlay();
    if (item.dataset?.crCrossScope) {
      item.click();
      drawerEl()?.close?.();
      return;
    }
    document.body.dataset.mobileNavDepth = 'sub';
    document.body.dataset.mobileNavDir = 'push';
    if (item.dataset.page) item.click();
    else item.click();
    const backBtn = document.getElementById('mobileBackBtn');
    if (backBtn) backBtn.hidden = false;
    drawerEl()?.close?.();
    if (window.scrollY > 0) window.scrollTo(0, 0);
  }

  function syncMobileBrowseList() {
    const host = document.getElementById('mobileBrowseGroups');
    if (!host) return;
    const defs = GROUPS[scope()] || GROUPS.personal;
    const items = sourceItems();
    const itemMap = new Map();
    items.forEach(item => {
      const key = item.dataset.page || item.id;
      if (key) itemMap.set(key, item);
    });
    const signature = defs.flatMap(g => g.keys)
      .map(key => {
        const item = itemMap.get(key);
        const visible = Boolean(item && !item.dataset.crScopeHidden && !item.hidden && item.style.display !== 'none');
        return `${key}:${visible ? '1' : '0'}:${item ? item.textContent.trim() : ''}`;
      }).join('|');
    if (signature === lastBrowseSignature) return;
    lastBrowseSignature = signature;
    const frag = document.createDocumentFragment();
    for (const groupDef of defs) {
      const visibleItems = groupDef.keys
        .map(key => ({ key, item: itemMap.get(key) }))
        .filter(({ item }) => item && !item.dataset.crScopeHidden && !item.hidden && item.style.display !== 'none');
      if (!visibleItems.length) continue;
      const section = document.createElement('section');
      section.className = 'mobile-browse-group';
      const heading = document.createElement('h3');
      heading.className = 'mobile-browse-group__title';
      heading.textContent = tr(groupDef.title);
      section.append(heading);
      const card = document.createElement('div');
      card.className = 'mobile-browse-group__card';
      for (const { key, item } of visibleItems) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mobile-browse-row';
        row.dataset.browseTarget = key;
        const iconWrap = document.createElement('span');
        iconWrap.className = 'mobile-browse-row__icon';
        const srcIconHost = item.querySelector('[data-fluent-icon]');
        if (srcIconHost) {
          const icon = document.createElement('span');
          icon.setAttribute('data-fluent-icon', srcIconHost.getAttribute('data-fluent-icon').replace(/-(16|20|24)-/, '-20-'));
          icon.setAttribute('data-fluent-size', '20');
          icon.setAttribute('aria-hidden', 'true');
          iconWrap.append(icon);
          window.FluentIcons?.mount?.(icon);
        }
        const label = document.createElement('span');
        label.className = 'mobile-browse-row__label';
        label.textContent = item.textContent.trim();
        const chevron = document.createElement('span');
        chevron.className = 'mobile-browse-row__chevron';
        chevron.textContent = '›';
        chevron.setAttribute('aria-hidden', 'true');
        row.append(iconWrap, label, chevron);
        row.addEventListener('click', () => activateSecondaryPage(item));
        card.append(row);
      }
      section.append(card);
      frag.append(section);
    }
    host.replaceChildren(frag);
  }

  function syncNavigation() {
    if (window.__crSyncingNav) return;
    window.__crSyncingNav = true;
    try {
    _syncNavigationInner();
    } finally {
      window.__crSyncingNav = false;
    }
  }

  function renderLinkContent(link, item) {
    const label = document.createElement('span');
    label.className = 'business-nav-label';
    label.textContent = item.textContent.trim();
    const iconHost = item.querySelector('[data-fluent-icon]');
    const icon = iconHost ? document.createElement('span') : item.querySelector('.sf-icon, svg')?.cloneNode(true);
    if (iconHost && icon) {
      icon.setAttribute('data-fluent-icon', iconHost.getAttribute('data-fluent-icon'));
      icon.setAttribute('data-fluent-size', iconHost.getAttribute('data-fluent-size') || '20');
    }
    link.replaceChildren();
    if (icon) link.append(icon);
    link.append(label);
    if (iconHost && icon) window.FluentIcons?.mount?.(icon);
  }

  function _syncNavigationInner() {
    const src = sourceNav();
    if (!src) return;
    const selected = getSelectedPage();
    if (mobileBrowseActive && selected && primaryTabPages().has(selected) && !isMobileViewport()) {
      closeBrowseOverlay();
    }
    if (!mobileBrowseActive && isMobileViewport()) {
      const isPrimary = primaryTabPages().has(selected);
      const backBtn = document.getElementById('mobileBackBtn');
      if (backBtn) backBtn.hidden = isPrimary || !selected;
      document.body.dataset.mobileNavDepth = (!isPrimary && selected) ? 'sub' : 'root';
    }
    syncBottomTabs(selected);
    syncMobileBrowseList();
    const items = sourceItems();
    document.querySelectorAll('blora-sidebar-nav.business-sidebar-navigation').forEach(nav => {
      if (nav.value !== (selected || '')) nav.value = selected || '';
      // 为新增的源 .nav-item 补齐已渲染的 <a> 链接（Blora 渲染后子容器为 .blora-sidebar-nav__group div）
      const navEl = nav.closest('.business-sidebar-host, .mobile-sidebar-drawer-content') || nav;
      for (const item of items) {
        if (item.dataset.crScopeHidden || item.hidden || item.style.display === 'none') continue;
        const value = getSourceItemKey(item, items.indexOf(item));
        if (navEl.querySelector(`.blora-sidebar-nav__link[data-value="${CSS.escape(value)}"]`)) continue;
        const tplLink = navEl.querySelector('.blora-sidebar-nav__link');
        const sec = item.closest('.nav-section');
        const secLabel = sec?.querySelector('.nav-section-title')?.textContent?.trim() || '';
        const groups = [...navEl.querySelectorAll('.blora-sidebar-nav__group')];
        const group = groups.find(g => (g.getAttribute('aria-label') || '') === secLabel) || groups[groups.length - 1] || navEl;
        let a;
        if (tplLink) {
          a = tplLink.cloneNode(true);
          a.removeAttribute('aria-current');
          a.removeAttribute('style');
        } else {
          a = document.createElement('a');
          a.className = 'blora-sidebar-nav__link';
        }
        a.dataset.value = value;
        a.setAttribute('href', item.dataset.page ? `#${item.dataset.page}` : '#');
        a.hidden = false;
        a.style.display = '';
        renderLinkContent(a, item);
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          item.click();
          drawerEl()?.close?.();
        });
        group.appendChild(a);
      }
      const links = nav.querySelectorAll('.blora-sidebar-nav__link');
      links.forEach((link, i) => {
        // 通过 href 或 value 匹配源 item
        const value = link.dataset?.value || link.getAttribute('value') || link.value || '';
        const item = items.find((c, idx) => getSourceItemKey(c, idx) === value);
        const hidden = !item || !!item.dataset.crScopeHidden || item.hidden || item.style.display === 'none';
        if (link.hidden !== hidden) link.hidden = hidden;
        if (item && !link.querySelector('.business-nav-label')) renderLinkContent(link, item);
      });
    });
  }

  function getSelectedPage() {
    if (mobileBrowseActive) return '';
    return sourceNav()?.querySelector('.nav-item.active')?.dataset.page || '';
  }

  function bindBottomTabs() {
    const tabs = bottomTabs();
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        if (suppressNextTabClick) { suppressNextTabClick = false; return; }
        if (document.body.dataset.mobileTabbar === 'minimized') {
          window.setMobileTabbarMinimized?.(false);
          document.body.dataset.mobileTabbar = 'expanded';
        }
        const isCurrent = tab.classList.contains('is-active');
        const page = tab.dataset.tabPage;
        if (isCurrent && !isTeam()) {
          if (tab.dataset.tabAction === 'browse' && document.body.dataset.mobileNavDepth === 'sub') openMobileBrowse(true);
          else if (document.body.dataset.mobileTabbar !== 'minimized') {
            window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
          }
          return;
        }
        if (page) activatePrimaryTab(page);
        else if (tab.dataset.tabAction === 'browse') openMobileBrowse();
      });
    });

    const bottomTabList = document.querySelector('#mobileBottomTabBar .mobile-bottom-tabbar__list');
    if (!bottomTabList) return;
    let dragging = false;
    let startX = 0;
    let moved = false;
    let scrubIndex = 0;
    const indexFromClientX = (clientX) => {
      const rect = bottomTabList.getBoundingClientRect();
      if (!rect.width) return 0;
      const rel = (clientX - rect.left) / rect.width;
      return Math.max(0, Math.min(bottomTabs().length - 1, rel * bottomTabs().length - 0.5));
    };
    bottomTabList.addEventListener('pointerdown', (e) => {
      if (!isMobileViewport() || document.body.dataset.mobileTabbar === 'minimized') return;
      dragging = true; moved = false; startX = e.clientX;
      scrubIndex = Number(bottomTabList.style.getPropertyValue('--tab-index')) || 0;
    });
    bottomTabList.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      if (!moved && Math.abs(e.clientX - startX) > 10) { moved = true; bottomTabList.classList.add('is-scrubbing'); try { bottomTabList.setPointerCapture?.(e.pointerId); } catch (_) {} }
      if (moved) {
        scrubIndex = indexFromClientX(e.clientX);
        bottomTabList.style.setProperty('--tab-index', scrubIndex.toFixed(3));
      }
    });
    const endScrub = (e) => {
      if (!dragging) return;
      dragging = false;
      bottomTabList.classList.remove('is-scrubbing');
      if (moved) {
        suppressNextTabClick = true;
        const targetIdx = Math.max(0, Math.min(bottomTabs().length - 1, Math.round(scrubIndex)));
        const targetTab = bottomTabs()[targetIdx];
        if (targetTab?.dataset.tabPage) activatePrimaryTab(targetTab.dataset.tabPage);
        else if (targetTab?.dataset.tabAction === 'browse') openMobileBrowse();
        setTimeout(() => { suppressNextTabClick = false; }, 50);
      }
      bottomTabList.releasePointerCapture?.(e.pointerId);
    };
    bottomTabList.addEventListener('pointerup', endScrub);
    bottomTabList.addEventListener('pointercancel', endScrub);
  }

  function bindTopbarChrome() {
    const toggle = document.getElementById('sidebarToggle');
    if (toggle) toggle.addEventListener('click', () => drawerEl()?.open?.());
    const themeMobile = document.getElementById('themeToggleMobile');
    if (themeMobile) themeMobile.addEventListener('click', () => window.themeManager?.toggle?.());
    const avatar = document.getElementById('mobileTopbarAvatar');
    if (avatar) {
      avatar.addEventListener('click', () => {
        const targetPage = isTeam() ? 'adminSettings' : 'settings';
        closeBrowseOverlay();
        const item = sourceItems().find(c => c.dataset.page === targetPage);
        if (item) activateSecondaryPage(item);
      });
    }
    const backBtn = document.getElementById('mobileBackBtn');
    if (backBtn) backBtn.addEventListener('click', handleBack);
    // 顶栏通知按钮委托给当前激活的 app（避免内联 app 在跨作用域时指向问题）
    document.querySelectorAll('#notificationsButtonMobile, #notificationsButton').forEach(btn => {
      btn.removeAttribute('onclick');
      btn.addEventListener('click', () => window.app?.openNotificationsModal?.());
    });
  }

  function handleBack() {
    const ctrl = shell()?.controller;
    if (isTeam()) {
      const adminStatsPage = document.getElementById('adminStatsPage');
      if (adminStatsPage?.classList.contains('active') && adminStatsPage.classList.contains('m-health-sub')) {
        document.body.dataset.mobileNavDir = 'pop';
        ctrl?.closeMobileStatsDetail?.();
        return;
      }
      const teamDetail = document.getElementById('teamDetailPanel');
      const teamsPage = document.getElementById('adminTeamsPage');
      if (teamsPage?.classList.contains('active') && teamDetail && teamDetail.style.display !== 'none') {
        document.body.dataset.mobileNavDir = 'pop';
        ctrl?.closeTeamDetail?.();
        return;
      }
      const adminSettingsShell = document.querySelector('#adminSettingsPage .settings-shell');
      if (document.getElementById('adminSettingsPage')?.classList.contains('active') && adminSettingsShell?.dataset.settingsView === 'detail') {
        document.body.dataset.mobileNavDir = 'pop';
        if (typeof ctrl?.closeAdminSettingsDetail === 'function') ctrl.closeAdminSettingsDetail();
        else document.getElementById('adminSettingsBackButton')?.click();
        return;
      }
    } else {
      const statsPage = document.getElementById('statsPage');
      if (statsPage?.classList.contains('active') && statsPage.classList.contains('m-health-sub')) {
        document.body.dataset.mobileNavDir = 'pop';
        ctrl?.closeMobileStatsDetail?.();
        return;
      }
      const sessionDetailWrap = document.getElementById('sessionDetailWrap');
      if (document.getElementById('sessionsPage')?.classList.contains('active') && sessionDetailWrap && sessionDetailWrap.style.display !== 'none') {
        document.body.dataset.mobileNavDir = 'pop';
        ctrl?.closeSessionDetail?.();
        return;
      }
      const settingsPage = document.getElementById('settingsPage');
      const settingsShell = settingsPage?.querySelector('.settings-shell');
      if (settingsPage?.classList.contains('active') && settingsShell?.dataset.settingsView === 'detail') {
        document.body.dataset.mobileNavDir = 'pop';
        if (typeof ctrl?.closeSettingsDetail === 'function') ctrl.closeSettingsDetail();
        else document.getElementById('settingsBackButton')?.click();
        return;
      }
    }
    openMobileBrowse(true);
  }

  function bindBrowsePageLogout() {
    document.getElementById('mobileBrowseLogoutBtn')?.addEventListener('click', () => {
      (isTeam() ? window.adminApp : window.app)?.logout?.();
    });
  }

  function bindCrossScopeLinks() {
    // 委托到常驻的 sourceNav，每次会话只绑一次，避免多次 mount 后单次点击触发多次 switchTo
    const src = sourceNav();
    if (!src || src.dataset.crCrossScopeBound) return;
    src.dataset.crCrossScopeBound = '1';
    src.addEventListener('click', (event) => {
      const item = event.target?.closest?.('.nav-item');
      if (!item) return;
      if (item.dataset.crCrossScope) {
        event.preventDefault();
        event.stopPropagation();
        drawerEl()?.close?.();
        shell()?.switchTo(item.dataset.crCrossScope);
      } else if (item.dataset.page && item.dataset.page.startsWith('plugin_')) {
        event.preventDefault();
        shell()?.controller?.navigateTo?.(item.dataset.page);
      }
    }, true);
  }

  function initGlobalListenersOnce() {
    if (initialized) return;
    initialized = true;

    // 顶部标题同步到大标题与移动端标题
    const mobileTitle = document.getElementById('mobilePageTitle');
    const largeTitle = document.getElementById('mobileLargeTitle');
    const syncLargeTitle = () => {
      const el = document.getElementById('mobileLargeTitle');
      const mt = document.getElementById('mobilePageTitle');
      if (el && mt && el.textContent !== mt.textContent.trim()) el.textContent = mt.textContent.trim();
    };
    if (mobileTitle) new MutationObserver(() => { syncLargeTitle(); syncNavigation(); }).observe(mobileTitle, { subtree: true, childList: true, characterData: true });
    if (largeTitle) syncLargeTitle();

    const pageTitle = document.getElementById('pageTitle');
    if (pageTitle) {
      new MutationObserver(() => {
        const mt = document.getElementById('mobilePageTitle');
        const title = pageTitle.textContent.trim();
        if (mt && title && mt.textContent.trim() !== title) mt.textContent = title;
      }).observe(pageTitle, { subtree: true, childList: true, characterData: true });
    }

    // 监听隐藏侧边源导航变化（如 capability 隐藏某项、active 类变化）
    document.addEventListener('click', (event) => {
      const navItem = event.target?.closest?.('.sidebar-nav .nav-item');
      if (navItem) setTimeout(syncNavigation, 0);
    });

    // scroll / resize chrome 效果
    let lastY = window.scrollY;
    let travel = 0;
    let ticking = false;
    const setMinimized = (value) => {
      const next = value ? 'minimized' : 'expanded';
      if (document.body.dataset.mobileTabbar !== next) document.body.dataset.mobileTabbar = next;
    };
    window.setMobileTabbarMinimized = setMinimized;
    const update = () => {
      ticking = false;
      if (!isMobileViewport()) {
        delete document.body.dataset.mobileScrolled;
        delete document.body.dataset.mobileTitleCollapsed;
        setMinimized(false);
        return;
      }
      const y = Math.max(0, window.scrollY);
      const delta = y - lastY;
      lastY = y;
      document.body.dataset.mobileScrolled = (y > 2) ? 'true' : 'false';
      document.body.dataset.mobileTitleCollapsed = (y > 30 || document.body.dataset.mobileNavDepth === 'sub') ? 'true' : 'false';
      const nearBottom = window.innerHeight + y >= document.documentElement.scrollHeight - 24;
      if (y < 80 || nearBottom) { travel = 0; setMinimized(false); return; }
      travel = (Math.sign(delta) === Math.sign(travel)) ? travel + delta : delta;
      setMinimized(travel > 28);
    };
    window.addEventListener('scroll', () => {
      if (!ticking) { ticking = true; requestAnimationFrame(update); }
    }, { passive: true });
    window.addEventListener('resize', () => {
      if (!ticking) { ticking = true; requestAnimationFrame(update); }
      syncNavigation();
    }, { passive: true });

    // 表格移动端卡片标签
    const labelTables = () => {
      const main = document.querySelector('.main-content');
      if (!main || !isMobileViewport()) return;
      main.querySelectorAll('.page table').forEach(table => {
        if (table.closest('[data-m-no-cards]')) return;
        const headRow = table.tHead?.rows[0];
        if (!headRow || headRow.cells.length < 2) return;
        const heads = [];
        for (const th of headRow.cells) {
          const text = (th.textContent || '').replace(/\s+/g, ' ').trim();
          for (let i = 0; i < (th.colSpan || 1); i++) heads.push(text);
        }
        table.classList.add('m-card-table');
        const titleIdx = heads.findIndex((h, i) => h && !headRow.cells[i]?.querySelector('input, blora-checkbox'));
        for (const tbody of table.tBodies) {
          for (const trEl of tbody.rows) {
            if (trEl.dataset.mLabeled === '1') continue;
            trEl.dataset.mLabeled = '1';
            let col = 0;
            for (const td of trEl.cells) {
              const h = heads[col] || '';
              if (!td.hasAttribute('data-label')) td.setAttribute('data-label', h);
              const onlyCheckbox = !td.textContent.trim() && td.querySelector('input[type="checkbox"], blora-checkbox') && !td.querySelector('button, a, .blora-button');
              if (onlyCheckbox) td.classList.add('m-card-select');
              else if (col === titleIdx && trEl.cells.length > 1) td.classList.add('m-card-title');
              else if (/操作|actions?/i.test(h) || (!h && td.querySelector('button, .blora-button, blora-dropdown'))) td.classList.add('m-card-actions');
              col += td.colSpan || 1;
            }
          }
        }
      });
    };
    let tableQueued = false;
    new MutationObserver(() => {
      if (tableQueued) return;
      tableQueued = true;
      requestAnimationFrame(() => { tableQueued = false; labelTables(); });
    }).observe(document.querySelector('.main-content') || document.body, { childList: true, subtree: true });
    window.addEventListener('resize', labelTables, { passive: true });
    labelTables();

    // 手势：左滑返回 + Sheet 下滑关闭（只注册一次）
    initGestures();

    // 模型库管理抽屉在跨页点击时关闭残留 .open
    customElements.whenDefined('blora-sidebar-nav').then(() => {
      requestAnimationFrame(() => syncNavigation());
    });

    // 管理侧模型库外链（adminModelLibraryPage 内部等）点击交给当前激活控制器处理已由页面 bridge 覆盖；
    // 顶栏通知按钮也做一次补齐（防止 early.js 后 innerHTML 替换）
    bindTopbarChrome();
  }

  function initGestures() {
    // 左侧边缘滑动返回
    let activeSwipe = false;
    let decided = false;
    let startX = 0, startY = 0, lastDx = 0, swipeStartTime = 0;
    let activePage = null;
    const resetSwipeStyles = () => {
      const bp = currentBrowsePage();
      if (activePage) {
        activePage.classList.remove('is-swipe-top');
        activePage.style.transition = '';
        activePage.style.transform = '';
      }
      if (bp) {
        bp.classList.remove('is-swipe-underlay');
        bp.style.transition = '';
        bp.style.transform = '';
        bp.style.opacity = '';
        if (!mobileBrowseActive) bp.hidden = true;
      }
      activePage = null;
      activeSwipe = false;
      decided = false;
      lastDx = 0;
    };
    document.addEventListener('touchstart', (e) => {
      if (!isMobileViewport() || e.touches.length !== 1) return;
      if (document.body.dataset.mobileNavDepth !== 'sub') return;
      if (document.querySelector('blora-dialog[open], dialog[open]')) return;
      const touch = e.touches[0];
      if (touch.clientX > 32) return;
      const pageEl = [...document.querySelectorAll('.lg-page.page.active')].find(p => p !== currentBrowsePage());
      if (!pageEl) return;
      activeSwipe = true; decided = false; startX = touch.clientX; startY = touch.clientY;
      swipeStartTime = performance.now(); lastDx = 0; activePage = pageEl;
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
      if (!activeSwipe || !activePage || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (!decided) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dy) > Math.abs(dx) || dx <= 0) { activePage = null; activeSwipe = false; return; }
        decided = true;
        activePage.classList.add('is-swipe-top');
        activePage.style.transition = 'none';
        const bp = currentBrowsePage();
        if (bp) {
          bp.hidden = false; bp.classList.add('is-swipe-underlay'); bp.style.transition = 'none';
        }
      }
      lastDx = Math.max(0, dx);
      const vw = window.innerWidth || 390;
      const progress = Math.min(1, lastDx / vw);
      activePage.style.transform = `translate3d(${lastDx}px, 0, 0)`;
      const bp = currentBrowsePage();
      if (bp) {
        bp.style.transform = `translate3d(${-28 + progress * 28}%, 0, 0)`;
        bp.style.opacity = String(0.72 + progress * 0.28);
      }
    }, { passive: true });
    const finishSwipe = () => {
      if (!activeSwipe || !activePage) { resetSwipeStyles(); return; }
      const dt = Math.max(1, performance.now() - swipeStartTime);
      const velocity = lastDx / dt;
      const shouldPop = lastDx > (window.innerWidth || 390) * 0.32 || velocity > 0.5;
      activePage.style.transition = 'transform 0.2s ease-out';
      const bp = currentBrowsePage();
      if (bp) bp.style.transition = 'transform 0.2s ease-out, opacity 0.2s ease-out';
      if (shouldPop) {
        activePage.style.transform = `translate3d(${window.innerWidth || 390}px, 0, 0)`;
        if (bp) { bp.style.transform = 'translate3d(0, 0, 0)'; bp.style.opacity = '1'; }
        setTimeout(() => { resetSwipeStyles(); openMobileBrowse(true, true); }, 190);
      } else {
        resetSwipeStyles();
      }
    };
    document.addEventListener('touchend', finishSwipe, { passive: true });
    document.addEventListener('touchcancel', finishSwipe, { passive: true });

    // Sheet 下滑关闭
    let sheet = null, dialogEl = null, sheetStartY = 0, startTimeSheet = 0, dy = 0, draggingSheet = false;
    document.addEventListener('touchstart', (e) => {
      if (!isMobileViewport() || e.touches.length !== 1) return;
      const target = e.target instanceof Element ? e.target : null;
      const content = target?.closest('blora-dialog[open] > .modal-content');
      if (!content) return;
      const header = target.closest('.modal-header');
      const rect = content.getBoundingClientRect();
      const inGrabZone = e.touches[0].clientY - rect.top < 28;
      if (!header && !inGrabZone) return;
      if (target.closest('button, a, input, textarea, select, blora-select, [contenteditable]')) return;
      sheet = content; dialogEl = content.parentElement;
      sheetStartY = e.touches[0].clientY; startTimeSheet = performance.now(); dy = 0; draggingSheet = false;
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
      if (!sheet) return;
      const raw = e.touches[0].clientY - sheetStartY;
      if (!draggingSheet) { if (raw < 6) return; draggingSheet = true; sheet.style.transition = 'none'; }
      dy = raw > 0 ? raw : raw / 4;
      sheet.style.transform = `translate3d(0, ${dy}px, 0)`;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    const endSheet = () => {
      if (!sheet) return;
      const el = sheet, dlg = dialogEl;
      sheet = null; dialogEl = null;
      if (!draggingSheet) return;
      const velocity = dy / Math.max(1, performance.now() - startTimeSheet);
      const dismiss = dy > Math.min(160, el.offsetHeight * 0.3) || (dy > 40 && velocity > 0.5);
      el.style.transition = 'transform 0.32s cubic-bezier(0.32, 0.72, 0, 1)';
      if (dismiss) {
        el.style.transform = 'translate3d(0, 100%, 0)';
        setTimeout(() => {
          const closeBtn = dlg.querySelector('.modal-close, [data-dismiss], [data-action="close"]');
          if (closeBtn) closeBtn.click();
          else if (typeof dlg.close === 'function') dlg.close();
          else dlg.removeAttribute('open');
          el.style.transition = ''; el.style.transform = '';
        }, 220);
      } else {
        el.style.transform = '';
        setTimeout(() => { el.style.transition = ''; }, 340);
      }
      draggingSheet = false;
    };
    document.addEventListener('touchend', endSheet, { passive: true });
    document.addEventListener('touchcancel', endSheet, { passive: true });
  }

  window.CrewShellNav = {
    initGlobalListenersOnce,
    mountForScope,
    syncNavigation,
    openMobileBrowse,
    closeBrowseOverlay,
    syncTopAndBrowseProfile,
  };
})();
