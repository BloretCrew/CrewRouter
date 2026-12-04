(function () {
  'use strict';

  const fallback = '/icons/oauth-app.svg';
  const trusted = /^\/(?:icons|assets)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:svg|png|webp|gif|jpe?g|ico)$/i;
  const source = value => typeof value === 'string' && trusted.test(value) ? value : fallback;

  function use(img, value) {
    img.src = source(value);
  }

  function markup(value) {
    return `<img data-oauth-icon src="${source(value)}" width="32" height="32" alt="">`;
  }

  document.addEventListener('error', event => {
    const img = event.target;
    if (img.matches?.('img[data-oauth-icon]') && img.getAttribute('src') !== fallback) use(img, fallback);
  }, true);

  window.OAuthClientIcon = { use, markup };
})();
