(function () {
  'use strict';

  function copyText(value) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(value);
    }
    return new Promise((resolve, reject) => {
      const area = document.createElement('textarea');
      area.value = value;
      area.style.cssText = 'position:fixed;top:-9999px;opacity:0;';
      document.body.append(area);
      area.select();
      try {
        const ok = document.execCommand('copy');
        area.remove();
        ok ? resolve() : reject(new Error('copy failed'));
      } catch (err) {
        area.remove();
        reject(err);
      }
    });
  }

  function initCopyButtons() {
    document.querySelectorAll('[data-copy-code]').forEach(btn => {
      const original = btn.innerHTML;
      let timer = null;
      btn.addEventListener('click', async () => {
        try {
          await copyText(btn.dataset.copyCode || '');
          clearTimeout(timer);
          btn.classList.add('is-copied');
          btn.setAttribute('aria-label', '已复制');
          btn.title = '已复制';
          btn.innerHTML = window.FluentIcons ? window.FluentIcons.svg('checkmark-16-regular', 16) : '✓';
          timer = setTimeout(() => {
            btn.classList.remove('is-copied');
            btn.setAttribute('aria-label', '复制用户码');
            btn.title = '复制用户码';
            btn.innerHTML = original;
          }, 1800);
        } catch (_) {
          btn.title = '复制失败，请手动记录用户码';
        }
      });
    });
  }

  function initCodeInput() {
    const input = document.getElementById('odUserCode');
    if (!input) return;
    const format = value => {
      const clean = value.toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g, '').slice(0, 8);
      return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
    };
    input.addEventListener('input', () => {
      const formatted = format(input.value);
      if (input.value !== formatted) input.value = formatted;
    });
  }

  function init() {
    initCopyButtons();
    initCodeInput();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
