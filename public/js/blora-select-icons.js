(function () {
  'use strict';

  const ICON_CLASS = 'blora-select-icon';
  const STYLE_ATTRIBUTE = 'data-blora-select-icons-style';
  const GENERIC_MODEL_ICON = '/icons/series/generic-model.svg';
  const MODEL_ICON_KEYS = [
    'id', 'model_id', 'modelId', 'current_model_id', 'current_model_name',
    'name', 'alias', 'model_name', 'upstream_model_id', 'series', 'model_series',
    'provider_name', 'provider', 'provider_base_url', 'base_url',
    'series_icon_url', 'model_series_icon_url', 'current_model_series_icon_url',
    'icon_url', 'model_icon_url', 'current_model_icon_url'
  ];
  const FALLBACK_ICON = '';
  const ICON_KEYS = [
    'icon', 'series_icon_url', 'model_series_icon_url', 'seriesIconUrl', 'modelSeriesIconUrl',
    'current_model_series_icon_url', 'model_icon_url', 'current_model_icon_url', 'icon_url'
  ];

  function sanitizeIconUrl(value) {
    const shared = window.ModelIcon?.safeIconUrl?.(value);
    if (shared) return shared;
    const raw = String(value ?? '').trim();
    if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return FALLBACK_ICON;
    if (raw.startsWith('/')) {
      if (raw.startsWith('//')) return FALLBACK_ICON;
      if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return FALLBACK_ICON;
      return raw.split('/').some(segment => segment === '..' || segment === '.') ? FALLBACK_ICON : raw;
    }
    if (!/^https?:\/\//i.test(raw)) return FALLBACK_ICON;
    try {
      const url = new URL(raw);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : FALLBACK_ICON;
    } catch (_) {
      return FALLBACK_ICON;
    }
  }

  function optionNodes(host) {
    return Array.from(host.querySelectorAll('blora-option'));
  }

  function optionValue(option) {
    return option.hasAttribute('value') ? option.getAttribute('value') ?? '' : String(option.textContent ?? '');
  }

  function readOptionIcons(host) {
    return optionNodes(host).map((option, index) => ({
      option,
      index,
      value: optionValue(option),
      iconUrl: sanitizeIconUrl(option.getAttribute('data-icon'))
    }));
  }

  function findOptionIcon(records, value, index) {
    if (index != null && records[index] && records[index].value === String(value)) {
      return records[index].iconUrl || '';
    }
    const matched = records.find(record => record.value === String(value));
    return matched?.iconUrl || '';
  }

  function optionIconFromData(option) {
    if (window.ModelIcon?.resolveModelIconUrl && option && typeof option === 'object') {
      const resolved = window.ModelIcon.resolveModelIconUrl(option, { fallback: false });
      const safeResolved = sanitizeIconUrl(resolved);
      return safeResolved && safeResolved !== GENERIC_MODEL_ICON ? safeResolved : '';
    }
    for (const key of ICON_KEYS) {
      const icon = sanitizeIconUrl(option?.[key]);
      if (icon && icon !== GENERIC_MODEL_ICON) return icon;
    }
    return '';
  }

  function optionHasModelIdentity(option) {
    if (!option || typeof option !== 'object') return false;
    return MODEL_ICON_KEYS.some(field => Boolean(option[field]));
  }

  function explicitOptionIcon(option) {
    return optionIconFromData(option);
  }

  function cacheOptionIcons(host, records) {
    if (!host || !(host._crOptionIcons instanceof Map)) return;
    for (const record of records) {
      if (!record.iconUrl) continue;
      const existing = host._crOptionIcons.get(record.value) || '';
      if (record.iconUrl === GENERIC_MODEL_ICON && existing && existing !== GENERIC_MODEL_ICON) continue;
      if (record.iconUrl !== existing) host._crOptionIcons.set(record.value, record.iconUrl);
    }
  }

  function sameOptionValue(option, key) {
    return String(option?.value ?? '') === String(key ?? '');
  }

  function findHostOption(host, key, index) {
    if (!Array.isArray(host?._options)) return null;
    if (index != null && host._options[index] && sameOptionValue(host._options[index], key)) {
      return host._options[index];
    }
    return host._options.find(option => sameOptionValue(option, key)) || null;
  }

  function findOptionRecord(records, key, index) {
    if (index != null && records[index]?.value === String(key)) return records[index];
    return records.find(record => record.value === String(key)) || null;
  }

  function currentSpecificIcon(host, key, index) {
    const option = findHostOption(host, key, index);
    const cached = host?._crOptionIcons?.get?.(String(key)) || '';
    const domOption = optionNodes(host).find(optionEl => optionValue(optionEl) === String(key));
    const domIcon = sanitizeIconUrl(domOption?.getAttribute?.('data-icon'));
    return explicitOptionIcon(option)
      || (cached && cached !== GENERIC_MODEL_ICON ? cached : '')
      || (domIcon && domIcon !== GENERIC_MODEL_ICON ? domIcon : '');
  }

  function setDomIcon(target, icon) {
    if (!target || typeof target.getAttribute !== 'function') return;
    if (icon) {
      if (target.getAttribute('data-icon') !== icon) target.setAttribute('data-icon', icon);
    } else if (target.hasAttribute?.('data-icon')) {
      target.removeAttribute('data-icon');
    }
  }

  function syncOptionTarget(host, key, icon) {
    const normalizedKey = String(key ?? '');
    const option = findHostOption(host, normalizedKey);
    if (option && icon) option.icon = icon;
    for (const target of optionNodes(host).filter(item => optionValue(item) === String(normalizedKey))) {
      setDomIcon(target, icon);
    }
  }

  function writeOptionIcon(host, key, icon, options = {}) {
    const normalizedKey = String(key ?? '');
    const cached = host._crOptionIcons.get(normalizedKey) || '';
    const existingSpecific = currentSpecificIcon(host, normalizedKey);
    const sanitized = sanitizeIconUrl(icon);
    const allowGeneric = options.fallback !== false;
    if (sanitized && sanitized !== GENERIC_MODEL_ICON) {
      host._crOptionIcons.set(normalizedKey, sanitized);
      syncOptionTarget(host, normalizedKey, sanitized);
      return;
    }
    if (existingSpecific) {
      host._crOptionIcons.set(normalizedKey, existingSpecific);
      syncOptionTarget(host, normalizedKey, existingSpecific);
      return;
    }
    if (cached && cached !== GENERIC_MODEL_ICON) return;
    if (allowGeneric) {
      host._crOptionIcons.set(normalizedKey, sanitized || GENERIC_MODEL_ICON);
      syncOptionTarget(host, normalizedKey, sanitized || GENERIC_MODEL_ICON);
    }
  }

  function syncOptionIcons(host) {
    const records = readOptionIcons(host);
    if (!(host._crOptionIcons instanceof Map)) host._crOptionIcons = new Map();
    cacheOptionIcons(host, records);
    if (!Array.isArray(host._options)) return records;
    host._options.forEach((option, index) => {
      const key = String(option.value ?? '');
      const domRecord = records[index]?.value === key ? records[index] : null;
      const domIcon = domRecord?.iconUrl || findOptionIcon(records, key, index);
      const cached = host._crOptionIcons.get(key) || '';
      const existing = explicitOptionIcon(option);
      const fallback = optionHasModelIdentity(option)
        ? sanitizeIconUrl(window.ModelIcon?.GENERIC_MODEL_ICON || GENERIC_MODEL_ICON)
        : '';
      const next = existing
        || (cached && cached !== GENERIC_MODEL_ICON ? cached : '')
        || (domIcon && domIcon !== GENERIC_MODEL_ICON ? domIcon : '')
        || fallback
        || cached
        || domIcon;
      if (next) host._crOptionIcons.set(key, next);
      if (next && option.icon !== next) option.icon = next;
      if (next) {
        const record = domRecord || records.find(item => item.value === key);
        const target = record?.option || null;
        setDomIcon(target, next);
      }
    });
    return records;
  }

  function optionIconForValue(host, records, value, index) {
    const key = String(value ?? '');
    const option = findHostOption(host, key, index);
    const domRecord = findOptionRecord(records, key, index);
    const domIcon = domRecord?.iconUrl || '';
    const cached = host._crOptionIcons?.get?.(key) || '';
    const optionIcon = explicitOptionIcon(option);
    const specific = optionIcon
      || (cached && cached !== GENERIC_MODEL_ICON ? cached : '')
      || (domIcon && domIcon !== GENERIC_MODEL_ICON ? domIcon : '');
    if (specific) {
      if (!host._crOptionIcons) host._crOptionIcons = new Map();
      host._crOptionIcons.set(key, specific);
      return specific;
    }
    if (optionHasModelIdentity(option)) {
      const generic = window.ModelIcon?.GENERIC_MODEL_ICON || GENERIC_MODEL_ICON;
      if (!host._crOptionIcons) host._crOptionIcons = new Map();
      host._crOptionIcons.set(key, generic);
      return generic;
    }
    if (cached) return cached;
    if (domIcon) return domIcon;
    return '';
  }

  function createIcon(iconUrl, className) {
    const img = document.createElement('img');
    img.className = `${ICON_CLASS} ${className || ''}`.trim();
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.loading = 'eager';
    img.decoding = 'async';
    img.draggable = false;
    img.addEventListener('error', () => {
      if (window.ModelIcon?.handleImageError) {
        window.ModelIcon.handleImageError(img);
        return;
      }
      if (img.dataset.usedGenericFallback === '1') {
        img.remove();
        return;
      }
      img.dataset.usedGenericFallback = '1';
      img.src = GENERIC_MODEL_ICON;
    });
    img.src = iconUrl;
    return img;
  }

  function ensureStyle(host) {
    const root = host.shadowRoot;
    if (!root || root.querySelector(`style[${STYLE_ATTRIBUTE}]`)) return;
    const style = document.createElement('style');
    style.setAttribute(STYLE_ATTRIBUTE, '');
    style.textContent = `
      .blora-select__option { display:flex; align-items:center; gap:8px; }
      .blora-select__option .${ICON_CLASS} { inline-size:18px; block-size:18px; flex:none; border-radius:5px; object-fit:contain; }
      .blora-select__option-label { min-inline-size:0; flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .blora-select__value { display:inline-flex; align-items:center; gap:7px; min-inline-size:0; }
      .blora-select__value .${ICON_CLASS} { inline-size:18px; block-size:18px; flex:none; border-radius:5px; object-fit:contain; }
      .blora-select__tags { align-items:center; }
      .blora-select__value .blora-tag { min-inline-size:0; max-inline-size:100%; white-space:nowrap; }
      .blora-select__value .blora-tag__close { flex:none; }
      .blora-tag__text { min-inline-size:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .blora-select__tags .blora-tag .${ICON_CLASS} { inline-size:16px; block-size:16px; }
      .blora-select__tags .blora-tag { display:inline-flex; align-items:center; gap:6px; }
    `;
    root.appendChild(style);
  }

  function enhanceOption(option, iconUrl) {
    if (!option) return;
    const existing = option.querySelector(`.${ICON_CLASS}`);
    if (!iconUrl) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      if (existing.getAttribute('src') !== iconUrl) existing.setAttribute('src', iconUrl);
      return;
    }
    const label = option.querySelector('.blora-select__option-label');
    if (label) {
      option.insertBefore(createIcon(iconUrl, ''), label);
      return;
    }
    const text = option.textContent || '';
    option.textContent = '';
    const img = createIcon(iconUrl, '');
    const span = document.createElement('span');
    span.className = 'blora-select__option-label';
    span.textContent = text;
    option.append(img, span);
  }

  function ensureTagStructure(tag) {
    if (!tag) return;
    const close = tag.querySelector('.blora-tag__close');
    if (tag.querySelector('.blora-tag__text')) return;
    const textNodes = Array.from(tag.childNodes).filter(node => node.nodeType === 3 && node.textContent.trim());
    if (!textNodes.length) return;
    const span = document.createElement('span');
    span.className = 'blora-tag__text';
    span.textContent = textNodes.map(node => node.textContent).join('');
    if (close) tag.insertBefore(span, close);
    else tag.appendChild(span);
    textNodes.forEach(node => node.remove());
  }

  function setSingleDisplayIcon(valueEl, iconUrl) {
    const existing = valueEl.querySelector(`:scope > .${ICON_CLASS}`);
    if (!iconUrl) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      if (existing.getAttribute('src') !== iconUrl) existing.setAttribute('src', iconUrl);
      return;
    }
    const textNodes = Array.from(valueEl.childNodes).filter(node => node.nodeType === 3 && node.textContent.trim());
    if (textNodes.length) {
      const text = textNodes.map(node => node.textContent).join('');
      textNodes.forEach(node => node.remove());
      const span = document.createElement('span');
      span.className = 'blora-select__option-label';
      span.textContent = text;
      valueEl.appendChild(span);
    }
    valueEl.insertBefore(createIcon(iconUrl, ''), valueEl.firstChild);
  }

  function enhanceDisplay(host, records) {
    if (!host._trigger) return;
    const valueEl = host._trigger.querySelector('.blora-select__value');
    if (!valueEl) return;
    const selected = Array.isArray(host.selectedOptions) ? host.selectedOptions : [];
    const multiple = !!host.multiple;
    const optionRecords = records || readOptionIcons(host);

    if (multiple) {
      const tags = Array.from(valueEl.querySelectorAll('.blora-tag--removable'));
      tags.forEach((tag, index) => {
        const item = selected[index];
        const iconUrl = item ? optionIconForValue(host, optionRecords, item.value, index) : '';
        const oldIcon = tag.querySelector(`.${ICON_CLASS}`);
        if (!iconUrl) {
          if (oldIcon) oldIcon.remove();
          return;
        }
        if (oldIcon) {
          if (oldIcon.getAttribute('src') !== iconUrl) oldIcon.setAttribute('src', iconUrl);
          return;
        }
        ensureTagStructure(tag);
        tag.insertBefore(createIcon(iconUrl, ''), tag.firstChild);
      });
      const more = valueEl.querySelector('.blora-tag:not(.blora-tag--removable)');
      if (more && !more.querySelector('.blora-tag__text')) {
        const text = more.textContent || '';
        more.textContent = '';
        const span = document.createElement('span');
        span.className = 'blora-tag__text';
        span.textContent = text;
        more.appendChild(span);
      }
      return;
    }

    const item = selected[0];
    const iconUrl = item ? optionIconForValue(host, optionRecords, item.value, 0) : '';
    setSingleDisplayIcon(valueEl, iconUrl);
  }

  function enhanceSelect(host) {
    if (!host || !host.shadowRoot) return;
    // 非激活页面中的下拉框暂不解析与渲染图标，页面激活时再统一增强。
    if (host.closest?.('.main-content > .page:not(.active)')) return;
    ensureStyle(host);
    const records = syncOptionIcons(host);
    const rendered = Array.from(host.shadowRoot.querySelectorAll('.blora-select__option'));
    rendered.forEach((option, index) => {
      const optionIndex = Number(option.dataset.index);
      const recordIndex = Number.isInteger(optionIndex) && optionIndex >= 0 ? optionIndex : index;
      const iconUrl = optionIconForValue(host, records, option.dataset.value ?? '', recordIndex);
      enhanceOption(option, iconUrl);
    });
    enhanceDisplay(host, records);
  }

  function patchPrototype() {
    const BloraSelect = customElements.get('blora-select');
    if (!BloraSelect || BloraSelect.prototype.__crBloraSelectIconsPatched) return;
    const proto = BloraSelect.prototype;
    const originalCollectOptions = proto._collectOptions;
    const originalRenderOptions = proto._renderOptions;
    const originalUpdateDisplay = proto._updateDisplay;
    if (typeof originalCollectOptions !== 'function'
      || typeof originalRenderOptions !== 'function'
      || typeof originalUpdateDisplay !== 'function') return;

    proto._collectOptions = function () {
      const result = originalCollectOptions.apply(this, arguments);
      enhanceSelect(this);
      return result;
    };

    proto._renderOptions = function () {
      const result = originalRenderOptions.apply(this, arguments);
      if (this.shadowRoot) {
        ensureStyle(this);
        const records = syncOptionIcons(this);
        const rendered = Array.from(this.shadowRoot.querySelectorAll('.blora-select__option'));
        rendered.forEach((option, index) => {
          const optionIndex = Number(option.dataset.index);
          const recordIndex = Number.isInteger(optionIndex) && optionIndex >= 0 ? optionIndex : index;
          const iconUrl = optionIconForValue(this, records, option.dataset.value ?? '', recordIndex);
          enhanceOption(option, iconUrl);
        });
      }
      return result;
    };

    proto._updateDisplay = function () {
      const result = originalUpdateDisplay.apply(this, arguments);
      enhanceDisplay(this);
      return result;
    };

    proto.__crBloraSelectIconsPatched = true;
  }

  function scan(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const hosts = [];
    if (root.matches?.('blora-select')) hosts.push(root);
    root.querySelectorAll?.('blora-select').forEach(host => hosts.push(host));
    hosts.forEach(enhanceSelect);
  }

  let observer = null;
  let scheduled = null;
  function observe() {
    if (observer || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver(mutations => {
      const affected = new Set();
      const addHostsIn = node => {
        if (node.nodeType !== 1) return;
        if (node.matches('blora-select')) affected.add(node);
        const parent = node.closest?.('blora-select');
        if (parent) affected.add(parent);
        node.querySelectorAll?.('blora-select').forEach(item => affected.add(item));
      };
      for (const mutation of mutations) {
        const target = mutation.target;
        const elementTarget = mutation.type === 'characterData' ? target?.parentElement : target;
        const option = elementTarget?.closest?.('blora-option') || (elementTarget?.matches?.('blora-option') ? elementTarget : null);
        const select = option?.closest?.('blora-select') || elementTarget?.closest?.('blora-select') || (elementTarget?.matches?.('blora-select') ? elementTarget : null);
        if (select) affected.add(select);
        for (const node of mutation.addedNodes || []) {
          addHostsIn(node);
          if (node.nodeType === 1) node.querySelectorAll?.('blora-option').forEach(item => {
            const host = item.closest('blora-select');
            if (host) affected.add(host);
          });
        }
        for (const node of mutation.removedNodes || []) addHostsIn(node);
      }
      if (scheduled) return;
      scheduled = queueMicrotask(() => {
        scheduled = null;
        affected.forEach(host => {
          if (!host || !host.isConnected) return;
          enhanceSelect(host);
        });
      });
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-icon', 'value', 'disabled'],
      characterData: true
    });
  }

  function activePageRoot() {
    return document.querySelector('.main-content > .page.active') || document;
  }

  function start() {
    patchPrototype();
    scan(activePageRoot());
    observe();
    window.addEventListener('crewrouter:page', () => {
      const root = activePageRoot();
      if (root !== document) scan(root);
    });
  }

  window.BloraSelectIcons = {
    sanitizeIconUrl,
    scan,
    enhanceSelect,
    GENERIC_MODEL_ICON,
    setOptionIcon(host, value, iconUrl, options = {}) {
      if (!host) return;
      if (!(host._crOptionIcons instanceof Map)) host._crOptionIcons = new Map();
      writeOptionIcon(host, value, iconUrl, options);
    },
    setOptions(host, items = []) {
      if (!host) return;
      if (!(host._crOptionIcons instanceof Map)) host._crOptionIcons = new Map();
      const valueMap = new Map();
      for (const item of items) {
        const value = typeof item === 'string' ? item : item?.value;
        if (value == null) continue;
        const key = String(value);
        const model = item && typeof item === 'object' ? item : null;
        valueMap.set(key, model);
        const specific = explicitOptionIcon(model);
        if (specific) {
          writeOptionIcon(host, key, specific);
          continue;
        }
        if (host._crOptionIcons.get(key) && host._crOptionIcons.get(key) !== GENERIC_MODEL_ICON) {
          syncOptionTarget(host, key, host._crOptionIcons.get(key));
          continue;
        }
        if (optionHasModelIdentity(model)) {
          const generic = window.ModelIcon?.GENERIC_MODEL_ICON || GENERIC_MODEL_ICON;
          writeOptionIcon(host, key, generic, { fallback: true });
        }
      }
      if (Array.isArray(host._options)) {
        host._options.forEach(option => {
          const key = String(option?.value ?? '');
          if (!valueMap.has(key)) return;
          const model = valueMap.get(key);
          if (!model) return;
          for (const field of MODEL_ICON_KEYS) {
            if (model[field] != null && option[field] == null) option[field] = model[field];
          }
          const icon = host._crOptionIcons.get(key) || '';
          if (icon) option.icon = icon;
        });
      }
      if (host.isConnected && host.shadowRoot) enhanceSelect(host);
    }
  };
  if (typeof customElements !== 'undefined' && typeof customElements.whenDefined === 'function') {
    customElements.whenDefined('blora-select').then(start).catch(start);
  } else {
    start();
  }
})();
