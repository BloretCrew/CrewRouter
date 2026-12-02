/* Shared Blora bootstrap for public pages. */
(function () {
  'use strict';

  function syncScheme() {
    var root = document.documentElement;
    var scheme = root.classList.contains('dark') ? 'dark' : 'light';
    root.setAttribute('data-blora-color-scheme', scheme);
  }

  function enhanceElement(element) {
    var classList = element.classList;
    if (!classList) return;
    var legacyButton = classList.contains('btn') && !classList.contains('blora-button');
    if (legacyButton) {
      classList.add('blora-button');
      if (classList.contains('btn-primary')) element.dataset.variant = 'primary';
      else if (classList.contains('btn-danger')) element.dataset.variant = 'danger';
      else if (classList.contains('btn-outline')) element.dataset.variant = 'outline';
      else if (classList.contains('btn-ghost')) element.dataset.variant = 'ghost';
      else if (classList.contains('btn-link')) element.dataset.variant = 'text';
      else if (!element.dataset.variant) element.dataset.variant = 'secondary';
      if (classList.contains('btn-sm')) element.dataset.size = 'sm';
      else if (classList.contains('btn-lg')) element.dataset.size = 'lg';
    }

    if ((element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') && classList.contains('input')) {
      classList.add('blora-input');
    }
    if (element.tagName === 'SELECT' && (classList.contains('select') || classList.contains('input'))) {
      classList.add('blora-input');
    }
  }

  function enhanceLegacyMarkup(root) {
    var scope = root && root.querySelectorAll ? root : document;
    if (scope !== document && scope.matches && scope.matches('button, a, input, textarea, select')) {
      enhanceElement(scope);
    }
    var elements = scope.querySelectorAll('button, a, input, textarea, select');
    for (var i = 0; i < elements.length; i++) enhanceElement(elements[i]);
  }

  syncScheme();
  enhanceLegacyMarkup(document);

  function isEventInside(event, path, el) {
    if (!el) return false;
    if (path.length > 0) return path.indexOf(el) !== -1;
    return event.target instanceof Node && el.contains(event.target);
  }

  function isPathMatchingSelector(path, selector) {
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (node && node.nodeType === 1 && typeof node.matches === 'function' && node.matches(selector)) {
        return true;
      }
    }
    return false;
  }

  function closeBloraSelect(el) {
    if (!el) return;
    if (el._overlay && el._overlay.options) {
      el._overlay.options.restoreFocus = false;
    }
    if (typeof el.close === 'function') {
      el.close('outside-pointer');
    } else {
      el._isOpen = false;
      var root = el.shadowRoot;
      if (root) {
        var popup = root.querySelector('.blora-select__popup');
        var trigger = root.querySelector('.blora-select__trigger');
        if (popup) popup.removeAttribute('data-open');
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
      }
    }
  }

  function closeBloraDropdown(el) {
    if (!el) return;
    if (typeof el.close === 'function') {
      el.close();
    } else {
      var inner = el.querySelector('.blora-dropdown[data-open]');
      if (inner) inner.removeAttribute('data-open');
      var trigger = el.querySelector('[data-dropdown-trigger]');
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
      var menu = el.querySelector('.blora-dropdown__menu');
      if (menu) menu.setAttribute('aria-hidden', 'true');
    }
    if (el.hasAttribute('open')) el.removeAttribute('open');
  }

  function closeOpenDropdownsOnOutsidePointer(event) {
    var path = typeof event.composedPath === 'function' ? event.composedPath() : [];

    var selects = document.querySelectorAll('blora-select');
    for (var i = 0; i < selects.length; i++) {
      var sel = selects[i];
      var isSelectOpen = Boolean(sel._isOpen || (sel.shadowRoot && sel.shadowRoot.querySelector('.blora-select__popup[data-open]')));
      if (isSelectOpen && !isEventInside(event, path, sel)) {
        closeBloraSelect(sel);
      }
    }

    var dropdowns = document.querySelectorAll('blora-dropdown');
    for (var j = 0; j < dropdowns.length; j++) {
      var dd = dropdowns[j];
      var isDropdownOpen = dd.hasAttribute('open') || Boolean(dd.querySelector('.blora-dropdown[data-open]'));
      if (isDropdownOpen && !isEventInside(event, path, dd)) {
        closeBloraDropdown(dd);
      }
    }

    var actionDropdowns = document.querySelectorAll('.admin-action-dropdown.open');
    for (var k = 0; k < actionDropdowns.length; k++) {
      if (!isEventInside(event, path, actionDropdowns[k])) {
        actionDropdowns[k].classList.remove('open');
      }
    }

    var testMenu = document.getElementById('adminTestDropdownMenu');
    if (testMenu && testMenu.style.display === 'block') {
      var testWrap = document.getElementById('adminTestDropdown') || testMenu;
      if (!isEventInside(event, path, testWrap)) {
        testMenu.style.display = 'none';
      }
    }

    var providerMore = document.getElementById('providerMoreDropdown');
    if (providerMore && providerMore.style.display === 'block') {
      var providerMoreBtn = document.getElementById('providerMoreMenuBtn');
      if (!isEventInside(event, path, providerMore) && !isEventInside(event, path, providerMoreBtn)) {
        if (window.adminApp && typeof window.adminApp.hideProviderMoreMenu === 'function') {
          window.adminApp.hideProviderMoreMenu();
        } else {
          providerMore.style.display = 'none';
          if (providerMoreBtn) providerMoreBtn.setAttribute('aria-expanded', 'false');
        }
      }
    }

    var rowMenus = document.querySelectorAll('.provider-row-dropdown');
    for (var r = 0; r < rowMenus.length; r++) {
      var rowMenu = rowMenus[r];
      if (rowMenu.style.display === 'block' && !isEventInside(event, path, rowMenu)) {
        var pid = rowMenu.id && rowMenu.id.indexOf('provider-row-menu-') === 0
          ? rowMenu.id.slice('provider-row-menu-'.length)
          : '';
        var rowTriggerSelector = pid ? '[data-row-menu-btn="' + pid + '"]' : '[data-row-menu-btn]';
        if (!isPathMatchingSelector(path, rowTriggerSelector)) {
          rowMenu.style.display = 'none';
          var card = rowMenu.closest('.admin-card');
          if (card) card.classList.remove('has-open-provider-menu');
          if (window.adminApp && window.adminApp._openProviderRowMenuId === pid) {
            window.adminApp._openProviderRowMenuId = null;
          }
        }
      }
    }

    var providerTagDropdown = document.getElementById('providerTagAssignDropdown');
    if (providerTagDropdown && !isEventInside(event, path, providerTagDropdown) && !isPathMatchingSelector(path, '.provider-tag-add-btn')) {
      providerTagDropdown.remove();
    }

    var keyTagDropdown = document.getElementById('tagAssignDropdown');
    if (keyTagDropdown && !isEventInside(event, path, keyTagDropdown) && !isPathMatchingSelector(path, '.key-tag-add-tag-btn')) {
      keyTagDropdown.remove();
    }

    var bubbleMenu = document.getElementById('libraryKeyBubbleMenu');
    if (bubbleMenu && !bubbleMenu.hidden && !isEventInside(event, path, bubbleMenu)) {
      var anchor = window.app && window.app._libraryKeyBubbleAnchor;
      if (!isEventInside(event, path, anchor) && !isPathMatchingSelector(path, '#libraryStickyKeyBtn, .ml-key-choice, [data-library-key-bubble-trigger]')) {
        if (window.app && typeof window.app.closeLibraryKeyBubble === 'function') {
          window.app.closeLibraryKeyBubble();
        } else {
          bubbleMenu.hidden = true;
          bubbleMenu.classList.remove('is-open', 'is-closing');
        }
      }
    }

    var stickyKeyMenu = document.getElementById('libraryStickyKeyMenu');
    if (stickyKeyMenu && stickyKeyMenu.style.display === 'block') {
      var stickyWrap = document.getElementById('libraryStickyKeyWrap') || stickyKeyMenu;
      if (!isEventInside(event, path, stickyWrap)) {
        if (window.app && typeof window.app.closeLibraryStickyKeyMenu === 'function') {
          window.app.closeLibraryStickyKeyMenu();
        } else {
          stickyKeyMenu.style.display = 'none';
          if (stickyWrap) stickyWrap.classList.remove('open');
        }
      }
    }

    var pgContextMenu = document.getElementById('pgContextMenu');
    if (pgContextMenu && pgContextMenu.style.display === 'block' && !isEventInside(event, path, pgContextMenu)) {
      pgContextMenu.style.display = 'none';
    }
  }

  document.addEventListener('pointerdown', closeOpenDropdownsOnOutsidePointer, true);

  document.addEventListener('click', function (event) {
    var openTimePanels = document.querySelectorAll('.blora-timepicker__panel[data-open]');
    if (!openTimePanels.length) return;
    var path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    for (var i = 0; i < openTimePanels.length; i++) {
      (function (panel) {
        var host = panel.closest('blora-timepicker') || panel.closest('.blora-timepicker') || panel.parentElement;
        if (!isEventInside(event, path, host)) {
          setTimeout(function () {
            if (panel.hasAttribute('data-open')) {
              panel.removeAttribute('data-open');
              var wrapper = panel.closest('.blora-timepicker');
              if (wrapper) wrapper.style.zIndex = '';
            }
          }, 0);
        }
      })(openTimePanels[i]);
    }
  }, true);

  if (window.MutationObserver) {
    new MutationObserver(function () {
      syncScheme();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var node = added[j];
          if (node.nodeType === Node.ELEMENT_NODE && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
            enhanceLegacyMarkup(node);
          }
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
}());
