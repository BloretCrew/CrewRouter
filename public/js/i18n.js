/**
 * CrewRouter i18n — client helpers.
 * Pattern ported from Bloret Translation Collector (window.BTC.t).
 * Catalog: source-as-key (Chinese original → translation). Missing key falls back to the key itself.
 */
(function () {
  'use strict';

  var LANG_KEY = 'cr_lang';
  var I18N_ATTRS = ['placeholder', 'title', 'aria-label', 'label', 'alt'];

  var I18N = {
    lang: 'zh',
    catalog: Object.create(null),

    t: function (key, vars) {
      if (key == null || key === '') return key;
      var cat = this.catalog || Object.create(null);
      var out = cat[key];
      // '' (explicitly set) renders nothing — used for measure-word fragments;
      // only a MISSING key falls back to the Chinese source.
      if (out == null) out = key;
      if (vars && typeof out === 'string') {
        out = out.replace(/\{(\w+)\}/g, function (_, k) {
          return vars[k] != null ? String(vars[k]) : '{' + k + '}';
        });
      }
      return out;
    },

    /** Apply translations to one element that carries data-i18n* attributes. */
    _translateElement: function (el) {
      if (!el || el.nodeType !== 1) return;
      var key = el.getAttribute('data-i18n');
      if (key != null && key !== '') {
        // <title> 的内容只能为纯文本，不能包裹子标签，否则标签串会被当作字面标题；
        // 因此对 <title> 直接设置 document.title，其余元素沿用 textContent。
        if (el.tagName === 'TITLE') {
          var title = this.t(key);
          if (document.title !== title) document.title = title;
        } else {
          var text = this.t(key);
          if (el.textContent !== text) el.textContent = text;
        }
      }
      for (var i = 0; i < I18N_ATTRS.length; i++) {
        var attr = I18N_ATTRS[i];
        var value = el.getAttribute('data-i18n-' + attr);
        if (value == null || value === '') continue;
        var translated = this.t(value);
        if (el.getAttribute(attr) !== translated) el.setAttribute(attr, translated);
      }
    },

    /** Apply translations to DOM: [data-i18n] textContent, [data-i18n-*] attributes. */
    applyDom: function (root) {
      root = root || document;
      var self = this;
      this._translateElement(root);
      if (!root.querySelectorAll) return;
      root.querySelectorAll('[data-i18n], [data-i18n-placeholder], [data-i18n-title], [data-i18n-aria-label], [data-i18n-label], [data-i18n-alt]').forEach(function (el) {
        self._translateElement(el);
      });
    },

    /**
     * Keep translating markup that is parsed or rendered after the catalog
     * arrives. Without this, a catalog that loads while <head> is still being
     * parsed would translate only the head and leave the body in the source
     * language.
     */
    _observeDom: function () {
      if (this._observer || typeof MutationObserver === 'undefined') return;
      var self = this;
      var pending = new Set();
      var flush = function () {
        if (!pending.size) return;
        var batch = Array.from(pending);
        pending.clear();
        Promise.resolve().then(function () {
          batch.forEach(function (el) { self.applyDom(el); });
        });
      };
      this._observer = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var mutation = mutations[i];
          if (mutation.type === 'attributes' && mutation.target.nodeType === 1) {
            pending.add(mutation.target);
            continue;
          }
          for (var j = 0; j < mutation.addedNodes.length; j++) {
            var node = mutation.addedNodes[j];
            if (node.nodeType === 1) pending.add(node);
          }
        }
        flush();
      });
      this._observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-i18n', 'data-i18n-placeholder', 'data-i18n-title', 'data-i18n-aria-label', 'data-i18n-label', 'data-i18n-alt'],
      });
    },


    setLang: function (lang) {
      this.lang = lang;
      try { localStorage.setItem(LANG_KEY, lang); } catch (e) { /* ignore */ }
      document.documentElement.setAttribute('lang', lang === 'zh' ? 'zh-CN' : lang);
      this.applyDom();
    },

    /** Load catalog for a language from our server proxy, then apply to DOM. */
    load: function (lang) {
      var self = this;
      lang = lang || this.current();
      try { localStorage.setItem(LANG_KEY, lang); } catch (e) { /* ignore */ }
      var finish = function () {
        self.lang = lang;
        try { localStorage.setItem(LANG_KEY, lang); } catch (e) { /* ignore */ }
        document.documentElement.setAttribute('lang', lang === 'zh' ? 'zh-CN' : lang);
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', function () {
            self.applyDom();
            document.dispatchEvent(new CustomEvent('i18n:ready', { detail: { lang: lang } }));
          }, { once: true });
        } else {
          self.applyDom();
          document.dispatchEvent(new CustomEvent('i18n:ready', { detail: { lang: lang } }));
        }
        return lang;
      };
      return fetch('/api/i18n/catalog?locale=' + encodeURIComponent(lang))
        .then(function (r) { return r.ok ? r.json() : {}; })
        .then(function (cat) {
          if (cat && typeof cat === 'object') {
            self.catalog = cat;
            self.catalog.__loaded = true;
          }
          self._observeDom();
          return lang;
        })
        .catch(function () { return lang; })
        .then(function (value) { return finish(); });
    },

    current: function () {
      try {
        var qs = new URLSearchParams(window.location.search).get('lang');
        if (qs === 'zh' || qs === 'en') {
          try { localStorage.setItem(LANG_KEY, qs); } catch (e) { /* ignore */ }
          return qs;
        }
      } catch (e) { /* ignore */ }
      try {
        var saved = localStorage.getItem(LANG_KEY);
        if (saved) return saved;
      } catch (e) { /* ignore */ }
      return 'zh';
    }
  };

  window.I18N = I18N;
  window.t = function (key, vars) { return I18N.t(key, vars); };

  // Boot: hydrate catalog before app scripts render.
  var cur = I18N.current();
  document.documentElement.setAttribute('lang', cur === 'zh' ? 'zh-CN' : cur);
  I18N.load(cur);

  // Wire up language switchers (sidebar footer + mobile topbar) once DOM is ready.
  function wireSwitchers() {
    ['langToggle', 'langToggleMobile'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el || el.dataset.i18nWired) return;
      el.dataset.i18nWired = '1';
      if (el.tagName === 'SELECT') {
        el.value = I18N.current();
        el.addEventListener('change', function () {
          I18N.load(el.value);
          var other = document.getElementById(id === 'langToggle' ? 'langToggleMobile' : 'langToggle');
          if (other && other.tagName === 'SELECT') other.value = el.value;
        });
      } else {
        el.addEventListener('blora-select', function (event) {
          var value = event.detail && event.detail.value;
          if (value) I18N.load(value);
        });
      }
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireSwitchers);
  } else {
    wireSwitchers();
  }
})();
