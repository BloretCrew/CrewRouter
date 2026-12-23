/* Shared client-side model icon resolution with a generic fallback. */
(function (global) {
  'use strict';

  const GENERIC_MODEL_ICON = '/icons/series/generic-model.svg';

  function safeIconUrl(value) {
    const raw = String(value ?? '').trim();
    if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
    if (raw.startsWith('/')) {
      if (raw.startsWith('//') || /[?#]/.test(raw)) return '';
      if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
      return raw.split('/').some(segment => segment === '.' || segment === '..') ? '' : raw;
    }
    if (!/^https?:\/\//i.test(raw)) return '';
    try {
      const url = new URL(raw);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : '';
    } catch (_) {
      return '';
    }
  }

  function resolveModelIconUrl(model, options = {}) {
    if (!model || typeof model !== 'object') return '';
    const rules = global.ModelSeriesRules;
    if (rules && typeof rules.resolveModelSeriesIcon === 'function') {
      const resolved = rules.resolveModelSeriesIcon(model, options);
      const safeResolved = safeIconUrl(resolved);
      if (safeResolved && safeResolved !== GENERIC_MODEL_ICON) return safeResolved;
      return options.fallback === false ? '' : (safeResolved || GENERIC_MODEL_ICON);
    }
    const candidates = [
      model.series_icon_url,
      model.model_series_icon_url,
      model.seriesIconUrl,
      model.modelSeriesIconUrl,
      model.current_model_series_icon_url,
      model.model_icon_url,
      model.current_model_icon_url,
      model.icon_url,
      options.fallbackIconUrl
    ]
      .map(safeIconUrl)
      .filter(Boolean);
    const preferred = candidates.find(url => url !== GENERIC_MODEL_ICON);
    if (preferred) return preferred;
    if (options.fallback === false) return candidates[0] || '';
    return GENERIC_MODEL_ICON;
  }

  function modelDisplayHtml(model, label, options = {}) {
    const text = escapeHtml(label == null ? '' : label, options.escape);
    if (!options.icon && options.icon !== undefined) return text;
    const icon = options.icon || modelIconHtml(model, options);
    if (!icon) return text;
    const className = options.wrapperClass || 'model-name-with-icon';
    return `<span class="${escapeHtml(className, options.escape)}">${icon}<span>${text}</span></span>`;
  }

  function escapeHtml(value, escape) {
    if (typeof escape === 'function') return escape(value);
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  function handleImageError(img) {
    if (!img || typeof img !== 'object') return;
    const fallback = safeIconUrl(GENERIC_MODEL_ICON);
    const current = safeIconUrl(img.getAttribute?.('src') || img.src);
    if (img.dataset?.usedGenericFallback === '1' || current === fallback) {
      img.remove?.();
      return;
    }
    if (img.dataset) img.dataset.usedGenericFallback = '1';
    if (fallback) img.src = fallback;
    else img.remove?.();
  }

  function modelIconHtml(model, options = {}) {
    const iconUrl = resolveModelIconUrl(model, options);
    if (!iconUrl) return '';
    const className = options.className || 'ml-model-series-icon';
    const escape = typeof options.escape === 'function'
      ? options.escape
      : value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    const onError = `window.ModelIcon&&window.ModelIcon.handleImageError?window.ModelIcon.handleImageError(this):this.remove()`;
    return `<img class="${escape(className)}" src="${escape(iconUrl)}" alt="" onerror="${escape(onError)}">`;
  }

  function modelIconOptionAttr(model, escape, options = {}) {
    if (!model || typeof model !== 'object') return '';
    const iconUrl = resolveModelIconUrl(model, options);
    if (!iconUrl) return '';
    const encode = typeof escape === 'function'
      ? escape
      : value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    return ` data-icon="${encode(iconUrl)}"`;
  }

  global.ModelIcon = { GENERIC_MODEL_ICON, safeIconUrl, resolveModelIconUrl, handleImageError, modelIconHtml, modelIconOptionAttr, modelDisplayHtml };
})(window);
