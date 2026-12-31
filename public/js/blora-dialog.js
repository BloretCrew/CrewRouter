// Shared Blora dialog adapter for legacy application call sites.
// The adapter keeps existing promise/call-site APIs while using official dialogs.
const Dialog = (() => {
  let sequence = 0;

  function getContainer() {
    let el = document.getElementById('global-dialog-container');
    if (!el) {
      el = document.createElement('div');
      el.id = 'global-dialog-container';
      document.body.appendChild(el);
    }
    return el;
  }

  function setContent(target, content) {
    if (!target) return;
    target.innerHTML = content || '';
  }

  function prepareLegacyDialog(dialog) {
    if (!dialog || dialog.dataset.legacyPrepared === 'true') return dialog;
    const content = dialog.querySelector(':scope > .modal-content');
    if (!content) return dialog;

    // Existing pages already provide their own header/body/footer. Keeping the
    // inner panel class would create a second panel inside Blora's shadow panel.
    content.classList.remove('blora-dialog__panel');
    // 先取页面为内容声明的宽度上限（行内 max-width 或 .modal-wide 等类），
    // 再改写内容样式；否则下面读到的永远是刚写回的 100%。
    const declaredMaxWidth = content.style.maxWidth
      || (content.classList.contains('modal-wide') ? getComputedStyle(content).maxWidth : '')
      || '';
    content.style.width = '100%';
    content.style.maxWidth = '100%';
    content.style.maxHeight = '100%';
    content.style.boxSizing = 'border-box';
    content.style.margin = '0';
    dialog.dataset.legacyPrepared = 'true';

    const hasSlottedHeader = Boolean(dialog.querySelector(':scope > [slot="title"], :scope > [slot="header"]'));
    const hasInnerHeader = Boolean(content.querySelector('.modal-header h2, .modal-header h3, .modal-header .modal-close, .modal-header button'));
    const hideShadowHeader = hasInnerHeader || !hasSlottedHeader;

    const applyShadowCompatibility = () => {
      const shadow = dialog.shadowRoot;
      if (!shadow) return false;
      const header = shadow.querySelector('.blora-dialog__header');
      const footer = shadow.querySelector('.blora-dialog__footer');
      const body = shadow.querySelector('.blora-dialog__body');
      if (header && hideShadowHeader) header.style.setProperty('display', 'none', 'important');
      if (footer) footer.style.setProperty('display', 'none', 'important');
      if (body) {
        body.style.setProperty('display', 'flex', 'important');
        body.style.setProperty('flex-direction', 'column', 'important');
        body.style.setProperty('min-height', '0', 'important');
        body.style.setProperty('overflow', 'hidden', 'important');
        body.style.setProperty('padding', '0', 'important');
        body.style.setProperty('background', 'transparent', 'important');
      }
      // 宽度：优先用页面为内容声明的上限（行内 max-width / .modal-wide 等），
      // 其次是组件按 size 给出的尺寸（sm 400 / lg 800）；都没有才放开。
      const hasWidthCap = declaredMaxWidth && declaredMaxWidth !== '100%' && declaredMaxWidth !== 'none';
      const panel = shadow.querySelector('.blora-dialog__panel');
      if (panel) {
        panel.style.setProperty('display', 'flex', 'important');
        panel.style.setProperty('flex-direction', 'column', 'important');
        if (hasWidthCap) panel.style.maxWidth = declaredMaxWidth;
        else if (!dialog.hasAttribute('size')) panel.style.maxWidth = 'none';
        panel.style.width = '100%';
        panel.style.background = 'transparent';
        panel.style.boxShadow = 'none';
        panel.style.borderRadius = '0';
        // 滚动交给内层 .modal-body（见下），面板自身保持 hidden 防止双滚动条
        panel.style.overflow = 'hidden';
      }

      // 高度：绝不要把内容的 "100%" 回写到面板——百分比在未定高父级上会解析为 none，
      // 面板应保留组件 CSS 的 calc(100dvh - …) 上限。
      // 旧版内容自带 header/body/footer。高度链路：
      // 面板（组件 CSS max-height + flex 列）→ shadow body（flex:1, min-height:0）
      // → .modal-content（flex:1）→ .modal-body（overflow-y:auto）滚动。
      if (body) {
        body.style.setProperty('flex', '1 1 auto', 'important');
      }
      content.style.display = 'flex';
      content.style.flexDirection = 'column';
      content.style.minHeight = '0';
      content.style.maxHeight = '100%';
      content.style.overflow = 'hidden';
      content.style.flex = '1 1 auto';
      const innerBody = content.querySelector('.modal-body');
      if (innerBody) {
        innerBody.style.setProperty('flex', '1 1 auto', 'important');
        innerBody.style.setProperty('min-height', '0', 'important');
        innerBody.style.setProperty('overflow-y', 'auto', 'important');
        innerBody.style.setProperty('-webkit-overflow-scrolling', 'touch', 'important');
      }
      return Boolean(body);
    };

    const ensureShadowCompatibility = () => {
      if (applyShadowCompatibility()) return;
      if (dialog.shadowRoot && window.MutationObserver) {
        const obs = new MutationObserver(() => {
          if (applyShadowCompatibility()) obs.disconnect();
        });
        obs.observe(dialog.shadowRoot, { childList: true });
      }
    };

    if (dialog.shadowRoot) ensureShadowCompatibility();
    else customElements.whenDefined('blora-dialog').then(() => {
      ensureShadowCompatibility();
      requestAnimationFrame(ensureShadowCompatibility);
    });
    return dialog;
  }

  function prepareAllDialogs(root) {
    const scope = root && root.querySelectorAll ? root : document;
    if (scope.matches?.('blora-dialog')) prepareLegacyDialog(scope);
    scope.querySelectorAll('blora-dialog').forEach(prepareLegacyDialog);
  }

  function createDialog({ title, content, footer, width, size, closeOnOutsideClick = true }) {
    const dialog = document.createElement('blora-dialog');
    dialog.id = `blora-dialog-${Date.now()}-${++sequence}`;
    // 从已迁移到 Liquid Glass 的页面打开时，确认框等临时弹窗同样使用玻璃外观
    if (document.querySelector?.('.page.active.lg-page') || document.body?.classList?.contains('lg-scope')) {
      dialog.classList?.add('lg-scope');
    }
    dialog.setAttribute('close-on-outside-click', closeOnOutsideClick ? 'true' : 'false');
    if (size) dialog.setAttribute('size', size);
    if (width) dialog.style.setProperty('--blora-dialog-max-width', typeof width === 'number' ? `${width}px` : width);

    const titleNode = document.createElement('span');
    titleNode.slot = 'title';
    setContent(titleNode, title);

    const body = document.createElement('div');
    setContent(body, content);
    dialog.append(titleNode, body);

    if (footer) {
      const footerNode = document.createElement('div');
      footerNode.slot = 'footer';
      setContent(footerNode, footer);
      dialog.appendChild(footerNode);
    }

    getContainer().appendChild(dialog);
    return dialog;
  }

  function removeDialogNow(dialog) {
    if (!dialog) return;
    // blora-dialog 在 disconnectedCallback 里会按 home 把自身迁回原容器；
    // 主动销毁前先清掉 home 并取消未完成的关闭动画，确保节点真正离开 DOM。
    if ('home' in dialog) dialog.home = null;
    if (typeof dialog.cancelCloseMotion === 'function') dialog.cancelCloseMotion();
    dialog.remove();
  }

  function scheduleRemove(dialog) {
    if (!dialog || !dialog.isConnected) return;
    dialog.style.pointerEvents = 'none';
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      removeDialogNow(dialog);
      return;
    }
    setTimeout(() => removeDialogNow(dialog), 260);
  }

  function removeAfterClose(dialog, callback) {
    let removed = false;
    const remove = (event) => {
      // blora-select / blora-dropdown dispatch their own blora-close events
      // that bubble to the host dialog. Only the dialog's own close may settle
      // or remove it.
      if (event && event.target !== dialog) return;
      if (removed) return;
      removed = true;
      scheduleRemove(dialog);
      if (callback) callback();
    };
    dialog.addEventListener('blora-close', remove, { once: true });
    return remove;
  }

  function render({ title, message, confirmText = t('确认'), cancelText = t('取消'), showCancel = true, danger = false, size }) {
    return new Promise((resolve) => {
      const footer = `${showCancel ? `<button type="button" class="blora-button" data-variant="outline" data-dialog-cancel>${cancelText}</button>` : ''}<button type="button" class="blora-button" data-variant="${danger ? 'danger' : 'primary'}" data-dialog-confirm>${confirmText}</button>`;
      const dialog = createDialog({
        title: t('提示'),
        content: title && message ? `<strong>${title}</strong><br>${message}` : title,
        footer,
        ...(size ? { size } : { width: 400 }),
      });
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        const remove = removeAfterClose(dialog, () => resolve(value));
        if (dialog.hasAttribute('open')) dialog.close('result');
        else remove();
      };
      dialog.addEventListener('click', (event) => {
        const target = event.target.closest?.('[data-dialog-confirm], [data-dialog-cancel]');
        if (target) finish(target.hasAttribute('data-dialog-confirm'));
      });
      dialog.addEventListener('blora-close', (event) => {
        if (event.target === dialog) finish(false);
      });
      dialog.show();
      window.CrewRouterLiquid?.scan?.(dialog);
    });
  }

  function alert(title, message, options = {}) {
    return render({ title, message, confirmText: options.confirmText || t('知道了'), showCancel: false, danger: options.danger || false });
  }

  function confirm(title, message, options = {}) {
    return render({ title, message, confirmText: options.confirmText || t('确认'), cancelText: options.cancelText || t('取消'), showCancel: true, danger: options.danger || false, size: options.size });
  }

  function showModal({ title, content, footer, width, closeOnOutsideClick }) {
    const dialog = createDialog({
      title, content, footer, width,
      ...(closeOnOutsideClick !== undefined ? { closeOnOutsideClick } : {})
    });
    let settled = false;
    let resolvePromise;
    const promise = new Promise((resolve) => { resolvePromise = resolve; });
    const settle = (value) => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('blora-close', onClose);
      scheduleRemove(dialog);
      resolvePromise(value);
    };
    const onClose = (event) => {
      if (event.target === dialog) settle(false);
    };
    const close = (value) => {
      if (settled) return;
      if (dialog.hasAttribute('open')) {
        dialog.close('api');
        // 若被 blora-before-close 监听阻止关闭，保持 promise 未决且不提前移除节点
        if (dialog.hasAttribute('open')) return;
        settle(value);
      } else {
        settle(false);
      }
    };
    dialog.addEventListener('blora-close', onClose);
    dialog.show();
    window.CrewRouterLiquid?.scan?.(dialog);
    return { close, promise, element: dialog };
  }

  return { alert, confirm, showModal, prepareAllDialogs };
})();

window.alert = (msg) => Dialog.alert(String(msg));
window.confirm = (msg) => Dialog.confirm(t('确认'), String(msg));

(function installLegacyDialogCompatibility() {
  function scan(root) {
    Dialog.prepareAllDialogs(root);
  }
  scan(document);
  document.addEventListener('DOMContentLoaded', () => scan(document), { once: true });
  if (window.MutationObserver) {
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
            if (node.tagName === 'BLORA-DIALOG' || node.childElementCount > 0) scan(node);
          }
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
})();
