(function () {
  'use strict';

  // Mirrors crates/blora-tui/src/view.rs SPINNER and
  // text_helpers::spinner(tick): the same ping-pong star sequence the TUI
  // shows while Blora is working.
  const BLORA_STAR_SPINNER = [
    '✦', '✧', '✩', '✪', '✫', '✬', '✭', '✮', '✯', '✰',
    '✴', '✵', '✶', '✷', '✸', '✹', '✺', '✻', '✼', '✽',
  ];

  function bloraStar(tick) {
    const count = BLORA_STAR_SPINNER.length;
    const period = 2 * (count - 1);
    const step = ((Number(tick) || 0) % period + period) % period;
    return BLORA_STAR_SPINNER[step < count ? step : period - step];
  }

  const BA_LOADER_INTERVAL = 420;
  function safeSeriesIconUrl(value) {
    const raw = String(value ?? '').trim();
    if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
    if (raw.startsWith('/')) {
      if (raw.startsWith('//') || /[?#]/.test(raw)) return '';
      if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
      return raw.split('/').some(segment => segment === '.' || segment === '..') ? '' : raw;
    }
    if (!/^https?:\/\//i.test(raw)) return '';
    try {
      const parsed = new URL(raw);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname ? parsed.href : '';
    } catch (_) {
      return '';
    }
  }

  function modelSeriesIconHtml(model, escape) {
    return window.ModelIcon?.modelIconHtml?.(model, {
      className: 'ba-model-series-icon',
      escape
    }) || '';
  }

  const BA_LOADER_SHAPES = (() => {
    const starD = (n, outer = 44, inner = 18, start = -90) => {
      const pts = [];
      for (let i = 0; i < n * 2; i += 1) {
        const r = i % 2 === 0 ? outer : inner;
        const a = (start + i * 180 / n) * Math.PI / 180;
        pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
      }
      return `M${pts.join(' L')} Z`;
    };
    const polyD = (n, r = 40, start = -90) => {
      const pts = [];
      for (let i = 0; i < n; i += 1) {
        const a = (start + i * 360 / n) * Math.PI / 180;
        pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
      }
      return `M${pts.join(' L')} Z`;
    };
    const burstD = (count, innerR, outerR) => {
      const parts = [];
      for (let i = 0; i < count; i += 1) {
        const a = i * (360 / count) * Math.PI / 180;
        parts.push(`M${(50 + innerR * Math.cos(a)).toFixed(2)} ${(50 + innerR * Math.sin(a)).toFixed(2)} L${(50 + outerR * Math.cos(a)).toFixed(2)} ${(50 + outerR * Math.sin(a)).toFixed(2)}`);
      }
      return parts.join(' ');
    };
    const circleD = (r) => `M50 ${50 - r} a${r} ${r} 0 1 0 0.01 0 Z`;
    const hexagramD = () => {
      const up = [];
      const dn = [];
      for (let i = 0; i < 3; i += 1) {
        const a1 = (-90 + i * 120) * Math.PI / 180;
        up.push(`${(50 + 42 * Math.cos(a1)).toFixed(2)} ${(50 + 42 * Math.sin(a1)).toFixed(2)}`);
        const a2 = (30 + i * 120) * Math.PI / 180;
        dn.push(`${(50 + 42 * Math.cos(a2)).toFixed(2)} ${(50 + 42 * Math.sin(a2)).toFixed(2)}`);
      }
      return `M${up.join(' L')} Z M${dn.join(' L')} Z`;
    };
    const gearD = (teeth, outerR, innerR) => {
      const total = teeth * 4;
      const pts = [];
      for (let i = 0; i < total; i += 1) {
        const m = i % 4;
        const r = m === 0 || m === 1 ? outerR : innerR;
        const a = (i * 360 / total) * Math.PI / 180;
        pts.push(`${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`);
      }
      return `M${pts.join(' L')} Z`;
    };
    const map = {
      star4: { d: starD(4, 45, 14), mode: 'stroke', sw: 5 },
      star5: { d: starD(5, 45, 18), mode: 'stroke', sw: 5 },
      star6: { d: starD(6, 44, 20), mode: 'stroke', sw: 5 },
      star7: { d: starD(7, 44, 21), mode: 'stroke', sw: 4.5 },
      star8: { d: starD(8, 44, 22), mode: 'stroke', sw: 4.5 },
      star9: { d: starD(9, 44, 24), mode: 'stroke', sw: 4 },
      star10: { d: starD(10, 44, 26), mode: 'stroke', sw: 4 },
      star12: { d: starD(12, 44, 30), mode: 'stroke', sw: 3.5 },
      star15: { d: starD(15, 44, 34), mode: 'stroke', sw: 3 },
      star3f: { d: starD(3, 45, 20), mode: 'fill' },
      star4f: { d: starD(4, 45, 14), mode: 'fill' },
      star5f: { d: starD(5, 45, 18), mode: 'fill' },
      star6f: { d: starD(6, 44, 20), mode: 'fill' },
      star8f: { d: starD(8, 44, 22), mode: 'fill' },
      star10f: { d: starD(10, 44, 26), mode: 'fill' },
      star12f: { d: starD(12, 44, 30), mode: 'fill' },
      sharp3: { d: starD(3, 47, 10), mode: 'stroke', sw: 4.5 },
      sharp5: { d: starD(5, 47, 12), mode: 'stroke', sw: 4.5 },
      sharp8: { d: starD(8, 47, 15), mode: 'stroke', sw: 4 },
      fat5: { d: starD(5, 40, 28), mode: 'stroke', sw: 5 },
      fat8: { d: starD(8, 40, 30), mode: 'stroke', sw: 5 },
      cross: { d: 'M50 6 L57 43 L94 50 L57 57 L50 94 L43 57 L6 50 L43 43 Z', mode: 'fill' },
      sparkle: { d: 'M50 6 Q54 46 94 50 Q54 54 50 94 Q46 54 6 50 Q46 46 50 6 Z', mode: 'fill' },
      hexagram: { d: hexagramD(), mode: 'stroke', sw: 4.5 },
      david: { d: hexagramD(), mode: 'fill' },
      burst4: { d: burstD(4, 12, 42), mode: 'stroke', sw: 6 },
      burst6: { d: burstD(6, 14, 42), mode: 'stroke', sw: 5 },
      burst8: { d: burstD(8, 15, 41), mode: 'stroke', sw: 5.5 },
      burst12: { d: burstD(12, 20, 42), mode: 'stroke', sw: 3.5 },
      burst16: { d: burstD(16, 22, 42), mode: 'stroke', sw: 3 },
      tri: { d: polyD(3, 42), mode: 'stroke', sw: 5 },
      sq: { d: polyD(4, 40, -45), mode: 'stroke', sw: 5 },
      penta: { d: polyD(5, 42), mode: 'stroke', sw: 5 },
      hexa: { d: polyD(6, 42), mode: 'stroke', sw: 5 },
      octa: { d: polyD(8, 42), mode: 'stroke', sw: 5 },
      deca: { d: polyD(10, 42), mode: 'stroke', sw: 5 },
      dot: { d: circleD(28), mode: 'fill' },
      circle: { d: circleD(38), mode: 'stroke', sw: 5 },
      ring: { d: circleD(36), mode: 'stroke', sw: 5.5, dash: [18, 12] },
      ringdot: { d: `${circleD(38)} ${circleD(12)}`, mode: 'fill', fillRule: 'evenodd' },
      gear6: { d: gearD(6, 42, 34), mode: 'fill' },
      gear8: { d: gearD(8, 42, 34), mode: 'fill' },
      gear12: { d: gearD(12, 42, 36), mode: 'stroke', sw: 3.5 },
    };
    const ids = ['star4', 'star5', 'star6', 'star7', 'star8', 'star9', 'star10', 'star12', 'star15', 'star3f', 'star4f', 'star5f', 'star6f', 'star8f', 'star10f', 'star12f', 'sharp3', 'sharp5', 'sharp8', 'fat5', 'fat8', 'cross', 'sparkle', 'hexagram', 'david', 'burst4', 'burst6', 'burst8', 'burst12', 'burst16', 'tri', 'sq', 'penta', 'hexa', 'octa', 'deca', 'dot', 'circle', 'ring', 'ringdot', 'gear6', 'gear8', 'gear12'];
    return ids.map(id => {
      const s = map[id];
      if (s.mode === 'fill') {
        const fr = s.fillRule === 'evenodd' ? ' fill-rule="evenodd"' : '';
        return `<path d="${s.d}" fill="currentColor" stroke="none"${fr}/>`;
      }
      const dash = s.dash ? ` stroke-dasharray="${s.dash.join(' ')}"` : '';
      return `<path d="${s.d}" fill="none" stroke="currentColor" stroke-width="${s.sw || 5}" stroke-linejoin="round" stroke-linecap="round"${dash}/>`;
    });
  })();

  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
  const motion = () => !(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

  // Markdown can change the parent of previously streamed text when a delimiter closes.
  // Keep fade deadlines by visible text offset, not by the transient HTML nodes.
  function revealText(body, previous) {
    const text = body.textContent;
    const old = previous?.textContent || '';
    let start = 0;
    while (start < text.length && text[start] === old[start]) start++;
    const added = text.length - start;
    // Per-glyph spans only pay off for a small tail; long replies stream as plain text.
    if (!added || added > 200 || text.length > 6000 || body.childElementCount > 160) return;
    const now = performance.now();
    const times = new Map();
    for (const [offset, time] of previous?._fadeTimes || []) {
      if (offset < start && time + 200 > now) times.set(offset, time);
    }
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let offset = 0;
    let next = Math.max(now, ...times.values());
    const step = Math.min(24, 320 / Math.max(1, text.length - start));
    const floor = Math.max(0, start - 64);
    const first = Math.max(floor, Math.min(start, ...times.keys()));
    for (const node of nodes) {
      const base = offset;
      offset += node.length;
      if (offset <= first) continue;
      const fragment = document.createDocumentFragment();
      const skip = Math.max(0, first - base);
      if (skip) fragment.append(node.data.slice(0, skip));
      const tail = node.data.slice(skip);
      let pos = base + skip;
      for (const part of segmenter ? segmenter.segment(tail) : tail) {
        const char = part.segment ?? part;
        if (pos >= start && char.trim()) {
          next = Math.min(now + 320, next + step);
          times.set(pos, next);
        }
        if (times.has(pos)) {
          const span = document.createElement('span');
          span.className = 'ba-glyph';
          span.style.animationDelay = `${times.get(pos) - now}ms`;
          span.textContent = char;
          fragment.append(span);
        } else fragment.append(char);
        pos += char.length;
      }
      node.replaceWith(fragment);
    }
    body._fadeTimes = times;
    if (times.size) {
      clearTimeout(body._fadeCleanupTimer);
      body._fadeCleanupTimer = setTimeout(() => {
        if (!body.isConnected) return;
        body.querySelectorAll('.ba-glyph').forEach(span => span.replaceWith(span.firstChild));
        body.normalize();
        delete body._fadeTimes;
      }, 560);
    }
  }

  const watchScrollerQuery = window.matchMedia?.('(max-width: 430px) and (max-height: 520px)');
  const WATCH_THREAD_DOM_BUDGET = 180;
  const WATCH_LIST_PAGE_SIZE = 24;
  const WATCH_MESSAGE_CHAR_LIMIT = 24000;
  const WATCH_PREVIEW_CHARS = 1800;
  const WATCH_ACTIVITY_ITEM_LIMIT = 4;
  const WATCH_NODE_RE = /<[a-z][a-z0-9:-]*(?:\s|>)/gi;
  const watchNodeCount = html => (String(html || '').match(WATCH_NODE_RE) || []).length;
  const messageText = (value) => {
    if (typeof value === 'string') return value;
    if (value == null) return '';
    if (typeof value === 'object') {
      try {
        const serialized = JSON.stringify(value);
        if (typeof serialized === 'string') return serialized;
      } catch (_) {}
    }
    return String(value);
  };
  async function fetchWithTimeout(url, init = {}, timeoutMs = 15000) {
    if (typeof AbortController !== 'function') {
      return fetch(url, init);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error(t('请求超时，请稍后重试'));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  function isSafeWorkspaceImagePath(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 1024
      && !value.includes('\\') && !value.includes('\0') && !value.startsWith('/')
      && value.split('/').every(segment => segment && segment !== '.' && segment !== '..')
      && /\.(?:png|jpe?g|webp|gif)$/i.test(value);
  }

  function extractWorkspaceImagePaths(text) {
    const found = String(text || '').match(/\.blora\/(?:images|attachments)\/[A-Za-z0-9_-]+\/[0-9a-f]{16,64}\.(?:png|jpe?g|webp|gif)/gi) || [];
    return [...new Set(found)].slice(0, 12);
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('error', event => {
      const target = event.target;
      if (target?.classList?.contains('ba-remote-image__img')) target.classList.add('ba-remote-image__img--failed');
    }, true);
  }

  function normalizeAttachmentList(list) {
    if (!Array.isArray(list)) return [];
    return list.map(item => {
      if (!item || typeof item !== 'object') return null;
      const meta = {
        id: item.id ?? null,
        kind: String(item.kind || 'file'),
        filename: String(item.filename || item.name || ''),
        mime: String(item.mime || ''),
        byte_size: Number(item.byte_size ?? item.bytes ?? 0) || 0,
      };
      if (item.dataUrl) meta.dataUrl = item.dataUrl;
      if (isSafeWorkspaceImagePath(item.path)) meta.path = item.path;
      return meta;
    }).filter(Boolean);
  }
  const normalizeMessage = (source, index) => {
    if (!source || typeof source !== 'object' || typeof source.role !== 'string' || !source.role) return null;
    const normalized = {
      ...source,
      content: messageText(source.content),
      reasoning: messageText(source.reasoning),
      _cacheOwner: source,
      _sourceIndex: index,
      _endSourceIndex: index,
    };
    normalized._cacheToolCalls = source.tool_calls && typeof source.tool_calls === 'object'
      ? {
        ref: source.tool_calls,
        status: source.tool_calls.status,
        error: source.tool_calls.error,
        name: source.tool_calls.name,
        arguments: source.tool_calls.arguments,
      }
      : null;
    return normalized;
  };
  const watchMarkdownNeedsPreview = (text) => {
    const value = String(text || '');
    if (value.length > WATCH_MESSAGE_CHAR_LIMIT) return true;
    if (value.length < 2500) return false;
    let lists = 0;
    let tables = 0;
    let fences = 0;
    let headings = 0;
    for (const line of value.split('\n')) {
      if (/^\s{0,3}(?:[-*+]|\d+[.)])\s+/.test(line)) lists += 1;
      else if (/^\s*\|.*\|\s*$/.test(line)) tables += 1;
      else if (/^\s*(?:```|~~~)/.test(line)) fences += 1;
      else if (/^\s{0,3}#{1,6}\s+/.test(line)) headings += 1;
    }
    return fences > 2 || tables > 8 || lists > 12 || headings > 16
      || (value.length > 8000 && lists + tables + fences > 4);
  };
  const watchTextPreview = (text) => {
    const value = String(text || '');
    if (value.length <= WATCH_MESSAGE_CHAR_LIMIT) return { preview: value, truncated: false };
    const head = value.slice(0, WATCH_PREVIEW_CHARS);
    const tail = value.slice(-WATCH_PREVIEW_CHARS);
    const omitted = Math.max(0, value.length - head.length - tail.length);
    return { preview: `${head}\n\n… ${omitted} ${t('字符')} …\n\n${tail}`, truncated: true };
  };
  let watchLayout = Boolean(watchScrollerQuery?.matches);
  watchScrollerQuery?.addEventListener?.('change', (event) => {
    watchLayout = event.matches;
    const thread = document.getElementById('baThread');
    if (thread) {
      thread._baThreadWindow = null;
      thread.classList.toggle('ba-thread--watch', watchLayout);
    }
    window.BloraAgentPage?.renderThread?.(true);
    const history = window.BloraAgentPage?._lastHistoryArgs;
    if (history && document.getElementById('baHistoryList')?.childElementCount) {
      window.BloraAgentPage.renderHistory(history.items, history.titleOf, history.metaOf);
    }
  });
  const watchPageActive = () => watchLayout
    && !!document.getElementById('bloraAgentPage')?.classList.contains('active');
  const flushWatchRender = () => {
    if (document.hidden || !window.BloraAgentPage?._watchRenderDirty) return;
    requestAnimationFrame(() => {
      if (!document.hidden) window.BloraAgentPage?.renderThread?.(true);
    });
  };
  for (const type of ['crewrouter:page', 'pageshow', 'hashchange', 'popstate']) {
    window.addEventListener(type, flushWatchRender, { passive: true });
  }
  document.addEventListener('visibilitychange', flushWatchRender, { passive: true });
  const threadFollowState = new WeakMap();

  function followStateFor(thread) {
    const main = thread.closest?.('.ba-main');
    // Watch CSS moves scrolling from the thread to the full main column.
    const scroller = watchLayout && main ? main : thread;
    let state = threadFollowState.get(thread);
    if (state?.scroller === scroller) return state;
    state = { scroller, follow: true, pinFrame: 0, programmatic: false };
    threadFollowState.set(thread, state);
    scroller.addEventListener?.('scroll', () => {
      if (state.programmatic) {
        return;
      }
      state.follow = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 48;
    }, { passive: true });
    return state;
  }

  function pinToBottom(_thread, state) {
    if (!state.follow || state.pinFrame || !state.scroller.isConnected) return;
    if (typeof requestAnimationFrame !== 'function') {
      state.programmatic = true;
      state.scroller.scrollTop = 1e9;
      return;
    }
    state.pinFrame = requestAnimationFrame(() => {
      state.pinFrame = 0;
      if (!state.follow || !state.scroller.isConnected) return;
      state.programmatic = true;
      // Assigning a large value clamps to the maximum scroll position without
      // forcing a synchronous scrollHeight layout read on every delta.
      state.scroller.scrollTop = 1e9;
      requestAnimationFrame(() => { state.programmatic = false; });
    });
  }

  function updateThread(thread, rows, live) {
    const scrollState = followStateFor(thread);
    const compactWatch = watchLayout || thread.classList.contains('ba-thread--watch');
    if (compactWatch && thread.childElementCount > 48) {
      thread.replaceChildren();
    }
    const old = new Map();
    const openRows = new Map();
    for (let node = thread.firstElementChild; node; node = node.nextElementSibling) {
      if (!node.dataset.exiting && node._rowKey) old.set(node._rowKey, node);
      if (node._rowKey && node.matches?.('details')) openRows.set(node._rowKey, node.open);
    }
    // The third tool wraps the first two in a group without changing their call IDs.
    // Preserve expanded/collapsed details even while live updates rebuild rows.
    const calls = new Map();
    for (const node of thread.querySelectorAll('details[data-call]')) {
      if (node.dataset.call) calls.set(node.dataset.call, node.open);
    }
    let cursor = thread.firstElementChild;
    let addedActivity = null;
    for (const [key, html, identity, message] of rows) {
      let row = old.get(key);
      const source = identity || (html.includes(' cr-fade-in') ? html.replace(/ cr-fade-in"/g, '"') : html);
      let inPlace = false;
      const watchStreaming = compactWatch && watchLayout && message?.role === 'assistant'
        && page.streaming && !watchMarkdownNeedsPreview(String(message.content || ''));
      if (row && row._source !== source && message?.role === 'assistant'
        && row.classList.contains('ba-bubble--assistant') && (!compactWatch || watchStreaming)) {
        inPlace = page.updateStreamingBubble(row, message, live);
        // Keep the previous source while streaming so the final render can
        // replace the temporary plain-text stream with formatted Markdown.
        if (inPlace && !page.streaming) row._source = source;
      }
      if (!inPlace && (!row || row._source !== source)) {
        const fresh = Dom.parseHTML(html).firstElementChild;
        if (!fresh) continue;
        if (!row && fresh.matches?.('details') && openRows.has(key)) fresh.open = openRows.get(key);
        const thought = fresh.querySelector('.ba-thinking-detail pre') || (fresh.matches('.ba-thinking-detail') && fresh.querySelector('pre'));
        if (thought && live && motion() && !compactWatch && !fresh.matches('.ba-activity')) revealText(thought, row?.querySelector('pre'));
        const body = fresh.querySelector('.ba-markdown');
        const prev = row?.querySelector('.ba-markdown');
        if (body && prev && prev._source === body.innerHTML) body.replaceWith(prev);
        else if (body && live && motion() && !compactWatch) {
          body._source = body.innerHTML;
          revealText(body, prev);
        } else if (body) body._source = body.innerHTML;
        if (fresh.matches?.('details[data-call]') && calls.has(fresh.dataset.call)) {
          fresh.open = calls.get(fresh.dataset.call);
        }
        for (const tool of fresh.querySelectorAll('details[data-call]')) {
          if (calls.has(tool.dataset.call)) {
            tool.open = calls.get(tool.dataset.call);
            if (tool.open && !row) fresh.open = true;
          }
        }
        if (row) {
          const details = new Map([...row.querySelectorAll('details')].map((el, i) => [el.dataset.call || i, el]));
          fresh.querySelectorAll('details').forEach((el, i) => {
            const last = details.get(el.dataset.call || i);
            if (last && last.classList[0] === el.classList[0]) el.open = last.open;
          });
          if (row.matches('.ba-activity')) {
            const before = row.querySelector('.ba-activity__items');
            const after = fresh.querySelector('.ba-activity__items');
            const items = [...after.children].map((item, i) => [item.dataset.call || `item:${i}`, item.outerHTML]);
            updateThread(before, items, live);
            if (!row.firstElementChild.isEqualNode(fresh.firstElementChild)) row.firstElementChild.replaceWith(fresh.firstElementChild);
          } else if (row.matches('details') && fresh.matches('details')) {
            if (row.dataset.status !== fresh.dataset.status && fresh.dataset.status) row.dataset.status = fresh.dataset.status;
            row.replaceChildren(...fresh.childNodes);
          } else {
            if (row === cursor) cursor = fresh;
            row.replaceWith(fresh);
            row = fresh;
          }
        } else {
          row = fresh;
          if (!compactWatch) row.classList.add('cr-fade-in');
          if (row.matches('.ba-activity')) addedActivity = row;
          const items = row.querySelector('.ba-activity__items');
          if (items) [...items.children].forEach((item, i) => {
            item._rowKey = item.dataset.call || `item:${i}`;
            item._source = item.outerHTML.replace(/ cr-fade-in"/g, '"');
          });
        }
        row._rowKey = key;
        row._source = source;
      }
      if (row !== cursor) thread.insertBefore(row, cursor);
      while (cursor && cursor.dataset.exiting) cursor = cursor.nextElementSibling;
      cursor = row.nextElementSibling;
    }
    let replacedByGroup = 0;
    while (cursor) {
      const next = cursor.nextElementSibling;
      if (!cursor.dataset.exiting) {
        const activityRow = cursor.matches?.('.ba-tool, .ba-activity, .ba-tool-wrap, .ba-thinking-detail');
        if (addedActivity && activityRow) {
          // 摘要组取代旧条目：旧条目立即让位，新组以整高淡入，避免两组高度动画叠加产生回弹。
          cursor.remove();
          replacedByGroup += 1;
        } else if (motion() && !compactWatch && activityRow) {
          const exiting = cursor;
          exiting.dataset.exiting = 'true';
          setTimeout(() => exiting.remove(), 260);
        } else {
          cursor.remove();
        }
      }
      cursor = next;
    }
    if (addedActivity && replacedByGroup) addedActivity.dataset.enteredGroup = 'true';
    pinToBottom(thread, scrollState);
  }

  const page = {
    bloraStar,
    localContextVersion: 0,
    mode: 'chat',
    admin: false,
    models: [],
    thinking: {},
    conversations: [],
    images: [],
    threads: [],
    messages: [],
    activeId: null,
    pendingApproval: null,
    draftAttachments: [],
    threadAttachments: [],
    uploads: 0,
    streaming: false,
    abort: null,
    bound: false,
    connectors: [],
    runLocation: 'cloud',
    connectorId: null,
    localThreadId: null,
    localRequestId: null,
    localEventAbort: null,
    localAssistant: '',
    localApprovals: [],
    localInputs: [],
    pendingUserEchoes: [],
    localPermission: 'auto',
    localRecap: null,
    localPlan: null,
    _planSignature: '',
    workspaces: [],
    selectedWorkspaceId: null,
    agentMode: 'code',
    localInterrupted: null,
    localReviewReady: false,
    localStopped: false,
    currentRunId: null,
    currentRequestId: null,
    localSequence: 0,
    crRunRequestId: null,
    optionsOpen: false,
    questionPages: {},
    starTimer: null,
    starTick: 0,
    _newApprovals: new Set(),
    _newInputs: new Set(),
    _shareOffered: new Set(),
    _shareAnswered: new Set(),
    _watchExpandedRows: new Set(),
    _pendingRefresh: null,
    daemonCloseTimer: null,

    mountBloraLoader(icon, active) {
      if (!icon) return;
      if (icon._loaderRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(icon._loaderRaf);
        icon._loaderRaf = null;
      }
      if (!active || !BA_LOADER_SHAPES.length) return;
      let idx = 0;
      let phase = 0;
      let lastNow = 0;
      icon.innerHTML = BA_LOADER_SHAPES[0];
      if (!motion()) {
        icon.style.transform = 'scale(1)';
        icon.style.opacity = '1';
        return;
      }
      const easeOutBack = (t) => {
        const c1 = 1.70158;
        const c3 = c1 + 1;
        return 1 + c3 * ((t - 1) ** 3) + c1 * ((t - 1) ** 2);
      };
      const tick = (now) => {
        if (icon.hidden || !icon.isConnected) {
          icon._loaderRaf = null;
          return;
        }
        if (!lastNow) lastNow = now;
        const dt = Math.min(64, now - lastNow);
        lastNow = now;
        phase += dt / BA_LOADER_INTERVAL;
        while (phase >= 1) {
          phase -= 1;
          idx = (idx + 1) % BA_LOADER_SHAPES.length;
          icon.innerHTML = BA_LOADER_SHAPES[idx];
        }
        const local = phase * BA_LOADER_INTERVAL;
        const enterEnd = BA_LOADER_INTERVAL * 0.473;
        const holdEnd = enterEnd + BA_LOADER_INTERVAL * 0.255;
        let scale;
        let op;
        if (local < enterEnd) {
          const p = local / enterEnd;
          scale = easeOutBack(p);
          op = Math.min(1, p * 3);
        } else if (local < holdEnd) {
          scale = 1;
          op = 1;
        } else {
          const e = (local - holdEnd) / (BA_LOADER_INTERVAL - holdEnd);
          scale = 1 - e * e * e;
          op = 1 - e * e;
        }
        icon.style.transform = `scale(${scale.toFixed(4)})`;
        icon.style.opacity = op.toFixed(3);
        if (typeof requestAnimationFrame === 'function') icon._loaderRaf = requestAnimationFrame(tick);
      };
      if (typeof requestAnimationFrame === 'function') icon._loaderRaf = requestAnimationFrame(tick);
    },

    setLoading(active, label) {
      const loader = document.getElementById('baLoader');
      const icon = document.getElementById('baLoaderIcon');
      const textEl = document.getElementById('baLoaderText');
      if (!loader) return;
      if (textEl && label) textEl.textContent = label;
      loader.hidden = !active;
      this.mountBloraLoader(icon, active);
    },

    async open(mode) {
      this.admin = window.app?.user?.isAdmin === true;
      const requested = mode === 'imagine' || mode === 'manage' || mode === 'chat' ? mode : 'chat';
      this.mode = requested === 'manage' && !this.admin ? 'chat' : requested;
      if (!this.admin && /\/manage$/.test(location.hash) && window.app?._writeConsoleHash) {
        window.app._writeConsoleHash('bloraAgent', { agentMode: 'chat' });
      }
      this.bind();
      this.syncUserAvatar();
      this.renderModeSwitch();
      this.applyModeChrome();
      this.syncComposerState();
      this.setLoading(true, t('正在加载…'));
      try {
        await Promise.all([this.loadModels(), this.loadBalance(), this.loadThinking(), this.loadConnectors()]);
        this.restoreRunLocation();
        try {
          const savedMode = localStorage.getItem('baAgentMode');
          if (['code', 'work', 'agent'].includes(savedMode)) this.agentMode = savedMode;
        } catch (_) {}
        this.applyModeChrome();
        await this.loadWorkspaces();
        this.renderAgentMode();
        await this.loadHistory();
        if (this.mode === 'chat' && this.activeId && this.runLocation === 'cloud') await this.loadConversation(this.activeId);
        else if (this.mode === 'chat' && this.activeId && this.runLocation === 'local') await this.loadLocalThread(this.activeId);
        else if (this.mode === 'manage' && this.activeId) await this.loadThread(this.activeId);
        else this.renderThread();
      } finally {
        this.setLoading(false);
        this.syncComposerState();
      }
    },

    bind() {
      if (this.bound) return;
      this.bound = true;
      this.installOptionsToggle();
      this.installPermissionSelect();
      this.installLocalContextControls();
      document.getElementById('baRecap')?.addEventListener('change', event => {
        this.recapOverride = event.target.checked;
        this.saveRecapChoice();
      });
      document.getElementById('baComposer')?.addEventListener('submit', (event) => {
        event.preventDefault();
        this.send();
      });
      document.getElementById('baInput')?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          this.send();
        }
      });
      document.getElementById('baStop')?.addEventListener('click', () => this.stopCurrentRun());
      // blora-select emits native input/change, not the blora-change event used
      // by tabs and segmented controls.
      document.getElementById('baRunLocation')?.addEventListener('change', (event) => this.selectRunLocation(event.currentTarget.value));
      document.getElementById('baConnectorManage')?.addEventListener('click', () => { this.toggleContextPanel(false); this.openConnectorManager(); });
      document.getElementById('baDaemonToggle')?.addEventListener('click', () => { this.toggleContextPanel(false); this.toggleDaemonPanel(); });
      document.getElementById('baDaemonPanel')?.addEventListener('click', (event) => {
        if (event.target.closest('[data-daemon-refresh]')) { this.refreshDaemonStatus().catch(() => {}); return; }
        if (event.target.closest('[data-daemon-close]')) this.hideDaemonPanel();
      });
      document.getElementById('baNew')?.addEventListener('click', () => { this.toggleHistory(false); this.startNew(); });
      document.getElementById('baHistoryBack')?.addEventListener('click', () => {
        this.toggleHistory(false);
        if (!watchLayout && window.innerWidth <= 640) {
          document.getElementById('mobileBackBtn')?.click();
        }
      });
      document.getElementById('baHistoryClose')?.addEventListener('click', () => this.toggleHistory(false));
      document.getElementById('baPickModel')?.addEventListener('click', () => this.openModelLibrary());
      const details = document.getElementById('baDetails');
      details?.addEventListener('beforetoggle', event => {
        if (event.newState !== 'open') return;
        const identity = document.querySelector('#bloraAgentPage .chat-identity');
        if (!identity) return;
        const rect = identity.getBoundingClientRect();
        const halfW = Math.min(225, window.innerWidth * 0.47);
        const centerX = Math.min(Math.max(rect.left + rect.width / 2, halfW + 8), window.innerWidth - halfW - 8);
        details.style.left = `${Math.round(centerX)}px`;
        details.style.top = `${Math.round(rect.bottom + 10)}px`;
        details.style.maxHeight = `${Math.max(160, window.innerHeight - rect.bottom - 24)}px`;
      });
      details?.addEventListener('toggle', event => {
        if (event.newState !== 'open') return;
        // Mode switch renders while the popover is hidden; measure it once visible.
        const track = details.querySelector('#baModeSwitch .blora-segmented');
        const activeItem = track?.querySelector('.blora-segmented__item[data-active]');
        const indicator = track?.querySelector(':scope > .blora-segmented__indicator');
        if (track && activeItem && indicator) {
          const trackRect = track.getBoundingClientRect();
          const itemRect = activeItem.getBoundingClientRect();
          indicator.style.left = `${itemRect.left - trackRect.left}px`;
          indicator.style.width = `${itemRect.width}px`;
        }
        requestAnimationFrame(() => {
          if (details.matches(':popover-open')) window.CrewRouterLiquid?.requestScan?.(details);
        });
      });
      details?.addEventListener('click', event => {
        if (event.target.closest('button') && !event.target.closest('#baModeSwitch')) details.hidePopover();
      });
      document.getElementById('baInput')?.addEventListener('input', ({ target }) => {
        this.syncComposerState();
        target.style.height = 'auto';
        target.style.height = `${target.scrollHeight + 2}px`;
      });
      const tools = document.getElementById('chat-tools');
      tools.addEventListener("beforetoggle", event => {
        if (event.newState !== "open") return;
        const rect = document.querySelector(".chat-plus").getBoundingClientRect();
        tools.style.left = `${Math.max(8, rect.left - 6)}px`;
        tools.style.bottom = `${innerHeight - rect.top + 8}px`;
        tools.style.maxHeight = `${Math.max(100, rect.top - 20)}px`;
      });
      tools.addEventListener("click", event => {
        const button = event.target.closest("button");
        if (!button) return;
        tools.hidePopover();
        if (button.dataset.pick) {
          const picker = document.createElement("input");
          picker.type = "file";
          picker.accept = "image/png,image/jpeg,image/webp,image/gif";
          if (button.dataset.pick === "camera") picker.setAttribute("capture", "environment");
          else picker.multiple = true;
          picker.onchange = () => this.uploadFiles(picker.files);
          picker.click();
        }
      });
      document.getElementById('baContextBtn')?.addEventListener('click', () => this.toggleContextPanel());
      document.querySelector('[data-ba-context-close]')?.addEventListener('click', () => this.toggleContextPanel(false));
      document.addEventListener('click', (event) => {
        const bubbleMenu = document.getElementById('baBubbleMenu');
        if (bubbleMenu && !bubbleMenu.hidden && !event.target.closest('#baBubbleMenu')) {
          this.hideBubbleMenu();
        }
        const historyMenu = document.getElementById('baHistoryMenu');
        if (historyMenu && !historyMenu.hidden && !event.target.closest('#baHistoryMenu')) {
          this.hideHistoryMenu();
        }
        const panel = document.getElementById('baContextPanel');
        if (!panel || panel.hidden) return;
        if (event.target.closest('#baContextPanel') || event.target.closest('#baContextBtn')) return;
        this.toggleContextPanel(false);
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          this.toggleContextPanel(false);
          this.hideBubbleMenu();
          this.hideHistoryMenu();
        }
      });
      document.getElementById('baThread')?.addEventListener('contextmenu', (event) => this.openBubbleMenu(event));
      document.getElementById('baThread')?.addEventListener('scroll', () => this.hideBubbleMenu(), { passive: true });
      document.getElementById('baBubbleMenu')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-bubble-action]');
        if (btn) this.runBubbleAction(btn.dataset.bubbleAction);
      });
      document.getElementById('baHistoryList')?.addEventListener('contextmenu', (event) => this.openHistoryMenu(event));
      document.getElementById('baHistoryList')?.addEventListener('scroll', () => this.hideHistoryMenu(), { passive: true });
      document.getElementById('baHistoryMenu')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-history-action]');
        if (btn) this.runHistoryAction(btn.dataset.historyAction);
      });
      document.getElementById('baHistoryToggle')?.addEventListener('click', () => this.toggleHistory(true));
      document.getElementById('baOverlay')?.addEventListener('click', () => this.toggleHistory(false));
      document.getElementById('baTemperature')?.addEventListener('input', (event) => {
        const label = document.getElementById('baTempVal');
        if (label) label.textContent = Number(event.target.value).toFixed(1);
      });
      document.getElementById('baModelPicker')?.addEventListener('click', () => this.openModelLibrary());
      document.getElementById('baThread')?.addEventListener('click', (event) => {
        const loadMore = event.target.closest('[data-thread-load-more]');
        if (loadMore) {
          this._loadMoreThreadHistory(document.getElementById('baThread'));
          return;
        }
        const loadNewer = event.target.closest('[data-thread-load-newer]');
        if (loadNewer) {
          this._loadLatestThreadHistory(document.getElementById('baThread'));
          return;
        }
        const watchExpand = event.target.closest('[data-watch-expand]');
        if (watchExpand) {
          const key = watchExpand.dataset.watchExpand || '';
          if (!key) return;
          if (this._watchExpandedRows.has(key)) this._watchExpandedRows.delete(key);
          else this._watchExpandedRows.add(key);
          this._invalidateMessageRenderCache();
          this.renderThread(true, { preserveScroll: true });
          return;
        }
        const pageButton = event.target.closest('[data-question-prev], [data-question-next]');
        if (pageButton) {
          const card = pageButton.closest('[data-input-card]');
          if (card) this.moveQuestion(card.dataset.inputCard, pageButton.hasAttribute('data-question-prev') ? -1 : 1);
          return;
        }
        const localApproval = event.target.closest('[data-local-approval]');
        if (localApproval) {
          this.decideLocalApproval(localApproval.dataset.localApproval, localApproval.dataset.runId, localApproval.dataset.decision === 'allow');
          return;
        }
        const localInput = event.target.closest('[data-local-input]');
        if (localInput) {
          this.answerLocalInput(localInput.dataset.localInput, localInput.dataset.runId);
          return;
        }
        const localRecapResume = event.target.closest('[data-local-recap-resume]');
        if (localRecapResume) {
          document.getElementById('baInput')?.focus();
          return;
        }
        const localReview = event.target.closest('[data-local-review]');
        if (localReview) {
          this.reviewLocalRun(localReview.dataset.localReview);
          return;
        }
        const shareReport = event.target.closest('[data-share-report]');
        if (shareReport) {
          this.submitErrorShare(shareReport.dataset.shareReport, shareReport.closest('[data-share-ask]'));
          return;
        }
        const shareDismiss = event.target.closest('[data-share-dismiss]');
        if (shareDismiss) {
          const callId = shareDismiss.dataset.shareDismiss;
          this._shareAnswered.add(callId);
          const shareMessage = this.messages.find(item => item.role === 'tool' && (item._shareKey === callId || String(item.tool_call_id || '') === callId));
          if (shareMessage) shareMessage._shareOffer = false;
          this.renderThread();
          return;
        }
        const button = event.target.closest('[data-decision]');
        if (!button || !this.pendingApproval) return;
        this.decide(this.pendingApproval.approval_id, button.dataset.decision);
      });
      document.getElementById('baAttachBtn')?.addEventListener('click', () => {
        document.getElementById('baAttachInput')?.click();
      });
      document.getElementById('baAttachInput')?.addEventListener('change', (event) => {
        this.uploadFiles(event.target.files);
        event.target.value = '';
      });
      document.getElementById('baLinkBtn')?.addEventListener('click', () => this.openLinkDialog());
      document.getElementById('baComposer')?.addEventListener('dragover', (event) => {
        if (this.mode !== 'manage' && this.mode !== 'chat') return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      });
      document.getElementById('baComposer')?.addEventListener('drop', (event) => {
        if (this.mode !== 'manage' && this.mode !== 'chat') return;
        event.preventDefault();
        if (event.dataTransfer?.files?.length) this.uploadFiles(event.dataTransfer.files);
      });
      document.getElementById('baInput')?.addEventListener('paste', (event) => {
        if (this.mode !== 'manage' && this.mode !== 'chat') return;
        const files = event.clipboardData?.files;
        if (files?.length) {
          event.preventDefault();
          this.uploadFiles(files);
        }
      });
      document.getElementById('baThread')?.addEventListener('click', (event) => {
        const button = event.target.closest('[data-reference-attachment]');
        if (!button) return;
        this.referenceAttachment(Number(button.dataset.referenceAttachment));
      });
      document.getElementById('baAttachments')?.addEventListener('click', (event) => {
        const button = event.target.closest('[data-remove-attachment]');
        if (!button) return;
        this.removeAttachment(Number(button.dataset.removeAttachment));
      });
    },

    installOptionsToggle() {
      const top = document.querySelector('.blora-agent-page .ba-top');
      if (!top || document.getElementById('baOptionsToggle')) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.id = 'baOptionsToggle';
      button.className = 'blora-button';
      button.dataset.variant = 'ghost';
      button.dataset.size = 'icon';
      button.title = t('选项');
      button.setAttribute('aria-label', t('选项'));
      button.setAttribute('aria-expanded', 'false');
      button.textContent = t('选项');
      const icon = document.createElement('span');
      icon.setAttribute('data-fluent-icon', 'options-20-regular');
      icon.setAttribute('data-fluent-size', '20');
      icon.setAttribute('aria-hidden', 'true');
      button.appendChild(icon);
      button.addEventListener('click', () => {
        this.optionsOpen = !this.optionsOpen;
        this.applyModeChrome();
      });
      top.appendChild(button);
    },

    toggleContextPanel(open) {
      const panel = document.getElementById('baContextPanel');
      const button = document.getElementById('baContextBtn');
      if (!panel) return;
      const next = open === undefined ? panel.hidden : !!open;
      panel.hidden = !next;
      button?.setAttribute('aria-expanded', String(next));
      if (!next) return;
      this.renderContextSummary();
      const page = panel.offsetParent;
      if (!page || !button) return;
      const pageRect = page.getBoundingClientRect();
      const buttonRect = document.querySelector('.blora-agent-page .chat-identity').getBoundingClientRect();
      const maxLeft = Math.max(0, pageRect.width - panel.offsetWidth);
      const left = Math.min(Math.max(0, buttonRect.left - pageRect.left), maxLeft);
      panel.style.left = `${Math.round(left)}px`;
    },

    renderContextSummary() {
      const label = document.getElementById('baContextSummary');
      const button = document.getElementById('baContextBtn');
      if (!label) return;
      if (this.runLocation !== 'local') {
        label.textContent = t('云端');
        label.setAttribute('data-i18n', '云端');
        if (button) {
          button.setAttribute('data-i18n-title', '会话设置');
          button.title = t('会话设置');
        }
        return;
      }
      const connector = this.connectorById(this.connectorId);
      const workspace = (this.workspaces || []).find(item => item.id === this.selectedWorkspaceId);
      const mode = { code: 'Code', work: 'Work', agent: 'Agent' }[this.agentMode] || 'Code';
      const workspaceName = workspace?.name || t('默认项目');
      label.removeAttribute('data-i18n');
      label.textContent = `${workspaceName} · ${mode}`;
      if (button) {
        button.removeAttribute('data-i18n-title');
        button.title = `${connector?.name || t('我的电脑')} · ${workspace?.path || t('默认项目')} · ${mode}`;
      }
    },

    installPermissionSelect() {
      const host = document.getElementById('baPermissionHost');
      if (!host || document.getElementById('baPermission')) return;
      const select = document.createElement('blora-select');
      select.id = 'baPermission';
      select.setAttribute('aria-label', t('运行权限'));
      select.setAttribute('title', t('运行权限'));
      [
        ['auto', t('自动模式')],
        ['acceptEdits', t('允许编辑')],
        ['default', t('默认确认')],
        ['plan', t('计划（只读）')],
        ['bypassPermissions', t('全自动')],
      ].forEach(([value, label]) => {
        const option = document.createElement('blora-option');
        option.setAttribute('value', value);
        option.textContent = label;
        select.appendChild(option);
      });
      let saved = 'auto';
      try { saved = this._permissionAlias(localStorage.getItem('baPermission') || 'auto'); } catch (_) {}
      this.localPermission = saved;
      select.value = saved;
      select.addEventListener('change', async (event) => {
        const target = event.currentTarget;
        const value = this._permissionAlias(target.value);
        const previous = this._permissionAlias(this.localPermission);
        let previousStored = 'auto';
        try { previousStored = this._permissionAlias(localStorage.getItem('baPermission') || 'auto'); } catch (_) {}
        this.localPermission = value;
        target.value = value;
        try { localStorage.setItem('baPermission', value); } catch (_) {}
        const persisted = await this.persistLocalPermission(value, { confirmed: value === 'bypassPermissions' });
        if (persisted === false) {
          this.localPermission = previous;
          target.value = previous;
          try { localStorage.setItem('baPermission', previousStored); } catch (_) {}
          return;
        }
        this.announceBypassPermission(previous, value);
      });
      host.appendChild(select);
    },

    _permissionAlias(value) {
      const raw = String(value || '').trim();
      const key = raw.toLowerCase();
      const map = {
        auto: 'auto', reviewed: 'auto',
        default: 'default', ask: 'default', normal: 'default', confirm: 'default',
        plan: 'plan', 'read-only': 'plan', readonly: 'plan', ro: 'plan',
        acceptedits: 'acceptEdits', 'auto-edit': 'acceptEdits', autoedit: 'acceptEdits',
        edit: 'acceptEdits', 'accept-edits': 'acceptEdits', edits: 'acceptEdits',
        bypasspermissions: 'bypassPermissions', yolo: 'bypassPermissions', bypass: 'bypassPermissions',
        'full-access': 'bypassPermissions', 'always-approve': 'bypassPermissions', yes: 'bypassPermissions',
      };
      return map[key] || map[raw] || 'auto';
    },

    async persistLocalPermission(value, options) {
      const confirmed = options?.confirmed === true;
      const permission = this._permissionAlias(value);
      if (permission === 'bypassPermissions' && !confirmed) return false;
      if (this.mode !== 'chat' || this.runLocation !== 'local' || !this.localThreadId) return;
      const connector = this.connectorById(this.connectorId);
      if (!connector?.online) return;
      try {
        const response = await fetch(`/api/connectors/threads/${this.localThreadId}/permission`, {
          method: 'POST', credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ permission_mode: permission, ...(confirmed ? { confirmed: true } : {}) }),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || t('设置运行权限失败'));
        }
      } catch (error) {
        this.appendError(error.message || t('设置运行权限失败'));
        return false;
      }
      return true;
    },

    announceBypassPermission(previous, next) {
      const previousPermission = this._permissionAlias(previous);
      const nextPermission = this._permissionAlias(next);
      if (nextPermission !== 'bypassPermissions' || previousPermission === 'bypassPermissions') return;
      const message = t('已进入全自动模式。智能体将跳过审批，请留意操作范围。');
      if (window.app?.showToast) {
        window.app.showToast(message, 'warning');
        return;
      }
      if (window.CrewRouterLiquid?.toast) {
        window.CrewRouterLiquid.toast(message, 'warning');
        return;
      }
      this.appendError(message);
    },

    syncPermissionSelect(value) {
      const permission = this._permissionAlias(value);
      this.localPermission = permission;
      const select = document.getElementById('baPermission');
      if (select) select.value = permission;
    },

    selectedPermission() {
      let stored = 'auto';
      try { stored = localStorage.getItem('baPermission') || 'auto'; } catch (_) {}
      return this._permissionAlias(this.localPermission || document.getElementById('baPermission')?.value || stored);
    },

    installLocalContextControls() {
      const host = document.getElementById('baLocalContext');
      if (!host || document.getElementById('baWorkspace')) return;
      const workspaceGroup = document.createElement('div');
      workspaceGroup.className = 'ba-run-location';
      workspaceGroup.id = 'baWorkspaceGroup';
      const label = document.createElement('span');
      label.className = 'ba-run-location__label';
      label.textContent = t('项目');
      const select = document.createElement('blora-select');
      select.id = 'baWorkspace';
      select.setAttribute('aria-label', t('项目'));
      select.addEventListener('change', (event) => {
        this.selectedWorkspaceId = event.currentTarget.value || null;
        try {
          if (this.connectorId) localStorage.setItem(`baWorkspace:${this.connectorId}`, this.selectedWorkspaceId || '');
        } catch (_) {}
        this.renderContextSummary();
      });
      const add = document.createElement('button');
      add.type = 'button';
      add.id = 'baWorkspaceAdd';
      add.className = 'blora-button';
      add.dataset.variant = 'ghost';
      add.dataset.size = 'icon';
      add.title = t('添加项目');
      add.setAttribute('aria-label', t('添加项目'));
      const addIcon = document.createElement('span');
      addIcon.setAttribute('data-fluent-icon', 'add-20-regular');
      addIcon.setAttribute('data-fluent-size', '20');
      addIcon.setAttribute('aria-hidden', 'true');
      add.appendChild(addIcon);
      add.addEventListener('click', () => this.openWorkspaceDialog());
      workspaceGroup.append(label, select, add);

      const modeGroup = document.createElement('div');
      modeGroup.className = 'ba-run-location';
      modeGroup.id = 'baAgentModeGroup';
      const modeLabel = document.createElement('span');
      modeLabel.className = 'ba-run-location__label';
      modeLabel.textContent = t('模式');
      const modeSelect = document.createElement('blora-select');
      modeSelect.id = 'baAgentMode';
      modeSelect.setAttribute('aria-label', t('智能体模式'));
      [['code', 'Code'], ['work', 'Work'], ['agent', 'Agent']].forEach(([value, text]) => {
        const option = document.createElement('blora-option');
        option.setAttribute('value', value);
        option.textContent = text;
        modeSelect.appendChild(option);
      });
      modeSelect.value = this.agentMode;
      modeSelect.addEventListener('change', (event) => this.selectAgentMode(event.currentTarget.value));
      modeGroup.append(modeLabel, modeSelect);

      const anchor = document.getElementById('baPermissionGroup');
      host.insertBefore(workspaceGroup, anchor || null);
      host.insertBefore(modeGroup, anchor || null);
      this.renderContextSummary();
    },

    async loadWorkspaces() {
      const select = document.getElementById('baWorkspace');
      if (!select) return;
      const connector = this.connectorById(this.connectorId);
      if (this.runLocation !== 'local' || !connector || !connector.online) {
        this.workspaces = [];
        select.replaceChildren();
        const option = document.createElement('blora-option');
        option.setAttribute('value', '');
        option.textContent = t('默认项目');
        select.appendChild(option);
        select.value = '';
        this.renderContextSummary();
        return;
      }
      try {
        const response = await fetch(`/api/connectors/${encodeURIComponent(connector.id)}/workspaces`, { credentials: 'same-origin' });
        const data = response.ok ? await response.json() : {};
        this.workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
      } catch (_) { this.workspaces = []; }
      const previous = this.selectedWorkspaceId || (() => {
        try { return localStorage.getItem(`baWorkspace:${connector.id}`) || null; } catch (_) { return null; }
      })();
      select.replaceChildren();
      if (!this.workspaces.length) {
        const option = document.createElement('blora-option');
        option.setAttribute('value', '');
        option.textContent = t('默认项目');
        select.appendChild(option);
        this.selectedWorkspaceId = '';
        select.value = '';
        this.renderContextSummary();
        return;
      }
      this.workspaces.forEach(workspace => {
        const option = document.createElement('blora-option');
        option.setAttribute('value', workspace.id);
        option.textContent = workspace.name || workspace.path;
        option.title = workspace.path || '';
        select.appendChild(option);
      });
      const values = new Set(this.workspaces.map(workspace => workspace.id));
      let next = previous && values.has(previous) ? previous : '';
      if (!next) {
        // Follow the daemon's startup workspace so the picker names the same
        // project the TUI shows instead of an anonymous "default" entry.
        const fallback = this.workspaces.find(workspace => workspace.default === true) || this.workspaces[0];
        next = fallback?.id || '';
      }
      this.selectedWorkspaceId = next;
      select.value = next;
      this.renderContextSummary();
    },

    renderWorkspaceSelection() {
      const select = document.getElementById('baWorkspace');
      if (select) select.value = this.selectedWorkspaceId || '';
      this.renderContextSummary();
    },

    renderAgentMode() {
      const select = document.getElementById('baAgentMode');
      if (select) select.value = this.agentMode;
      this.renderContextSummary();
    },

    async selectAgentMode(mode) {
      const next = ['code', 'work', 'agent'].includes(mode) ? mode : 'code';
      const previous = this.agentMode;
      this.agentMode = next;
      this.renderAgentMode();
      try { localStorage.setItem('baAgentMode', next); } catch (_) {}
      if (this.mode !== 'chat' || this.runLocation !== 'local' || !this.localThreadId) return;
      const connector = this.connectorById(this.connectorId);
      if (!connector?.online) return;
      try {
        const response = await fetch(`/api/connectors/threads/${this.localThreadId}/mode`, {
          method: 'POST', credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ mode: next }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('切换模式失败'));
      } catch (error) {
        this.agentMode = previous;
        this.renderAgentMode();
        this.appendError(error.message);
      }
    },

    openWorkspaceDialog() {
      if (typeof Dialog === 'undefined') return;
      const connector = this.connectorById(this.connectorId);
      if (this.runLocation !== 'local' || !connector?.online) return this.appendError(t('所选连接器当前离线'));
      const modal = Dialog.showModal({
        title: t('添加项目'),
        width: 640,
        content: `<div class="ba-folder-picker">`
          + `<div class="ba-folder-picker__address">`
          + `<input id="baWorkspacePath" class="blora-input input ba-folder-picker__path" type="text" inputmode="text" autocomplete="off" spellcheck="false" aria-label="${Dom.escapeHtml(t('文件夹路径'))}" placeholder="${Dom.escapeHtml(t('输入文件夹路径'))}">`
          + `<button type="button" class="blora-button" data-variant="outline" data-folder-go>${Dom.escapeHtml(t('前往'))}</button>`
          + `</div>`
          + `<div class="ba-folder-picker__list" id="baWorkspaceList" role="listbox" aria-label="${Dom.escapeHtml(t('文件夹'))}"></div>`
          + `<p class="ba-question__hint" id="baWorkspaceHint"></p>`
          + '</div>',
        footer: `<button type="button" class="blora-button" data-variant="outline" data-workspace-cancel>${Dom.escapeHtml(t('取消'))}</button>`
          + `<button type="button" class="blora-button" data-variant="primary" data-workspace-save disabled>${Dom.escapeHtml(t('选择此文件夹'))}</button>`
      });
      const element = modal.element;
      const pathInput = element.querySelector('#baWorkspacePath');
      const list = element.querySelector('#baWorkspaceList');
      const hint = element.querySelector('#baWorkspaceHint');
      const save = element.querySelector('[data-workspace-save]');
      let current = null;
      let browseSeq = 0;
      element.querySelector('[data-workspace-cancel]')?.addEventListener('click', () => element.close('cancel'));

      const showMessage = (text, tone) => {
        const message = document.createElement('p');
        message.className = 'ba-folder-picker__empty';
        if (tone) message.dataset.tone = tone;
        message.textContent = text;
        list.replaceChildren(message);
      };

      const load = async (path) => {
        const seq = ++browseSeq;
        save.disabled = true;
        current = null;
        pathInput.disabled = true;
        showMessage(t('正在读取文件夹...'));
        try {
          const query = path ? `?path=${encodeURIComponent(path)}` : '';
          const response = await fetch(`/api/connectors/${encodeURIComponent(connector.id)}/workspaces/browse${query}`, { credentials: 'same-origin' });
          const data = await response.json().catch(() => ({}));
          if (seq !== browseSeq) return;
          if (!response.ok) throw new Error(data.error || t('读取文件夹失败'));
          current = data.path;
          pathInput.value = data.path;
          pathInput.disabled = false;
          hint.removeAttribute('data-tone');
          hint.textContent = Array.isArray(data.roots) && data.roots.length
            ? `${t('可选范围')}：${data.roots.join('、')}`
            : '';
          list.replaceChildren();
          const addRow = (label, target, icon, size) => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'ba-folder-picker__row';
            row.setAttribute('role', 'option');
            const iconEl = document.createElement('span');
            iconEl.setAttribute('data-fluent-icon', icon);
            iconEl.setAttribute('data-fluent-size', size);
            iconEl.setAttribute('aria-hidden', 'true');
            const name = document.createElement('span');
            name.className = 'ba-folder-picker__name';
            name.textContent = label;
            row.append(iconEl, name);
            row.addEventListener('click', () => load(target));
            list.appendChild(row);
          };
          if (data.parent) addRow(t('上级目录'), data.parent, 'arrow-up-16-regular', '18');
          const entries = Array.isArray(data.entries) ? data.entries : [];
          entries.forEach(entry => addRow(entry.name, entry.path, 'folder-20-regular', '18'));
          if (!data.parent && !entries.length) showMessage(t('没有子文件夹'));
          save.disabled = false;
        } catch (error) {
          if (seq !== browseSeq) return;
          current = null;
          pathInput.disabled = false;
          showMessage(error.message, 'danger');
        }
      };

      save?.addEventListener('click', async () => {
        if (!current) return;
        save.disabled = true;
        try {
          const response = await fetch(`/api/connectors/${encodeURIComponent(connector.id)}/workspaces`, {
            method: 'POST', credentials: 'same-origin',
            headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ path: current }),
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || t('添加项目失败'));
          element.close('added');
          await this.loadWorkspaces();
          if (data.id) {
            this.selectedWorkspaceId = data.id;
            this.renderWorkspaceSelection();
            try { localStorage.setItem(`baWorkspace:${connector.id}`, data.id); } catch (_) {}
          }
        } catch (error) {
          hint.textContent = error.message;
          hint.dataset.tone = 'danger';
          save.disabled = false;
        }
      });
      const navigateToPath = () => {
        const path = pathInput.value.trim();
        if (path) load(path);
        else load('');
      };
      element.querySelector('[data-folder-go]')?.addEventListener('click', navigateToPath);
      pathInput.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); navigateToPath(); }
      });
      load('');
    },

    renderModeSwitch() {
      const host = document.getElementById('baModeSwitch');
      if (!host) return;
      const modes = this.admin ? ['chat', 'imagine', 'manage'] : ['chat', 'imagine'];
      const labels = { chat: 'Chat', imagine: 'Imagine', manage: 'Manage' };
      const modeSet = modes.join(' ');
      const current = host.querySelector('blora-segmented');
      if (current?.dataset.modeSet === modeSet) {
        // Keep the track and glass indicator mounted through a mode switch.
        // The vendor has already updated selection on click; sync only for hash/navigation changes.
        if (current.value !== this.mode) {
          const button = [...current.querySelectorAll('.blora-segmented__item')].find(el => el.dataset.value === this.mode);
          if (button) button.click();
          else if (!current.querySelector('.blora-segmented')) current.setAttribute('value', this.mode);
        }
        return;
      }
      const control = document.createElement('blora-segmented');
      control.dataset.modeSet = modeSet;
      control.setAttribute('value', this.mode);
      modes.forEach((mode) => {
        const segment = document.createElement('blora-segment');
        segment.setAttribute('value', mode);
        segment.setAttribute('label', labels[mode]);
        if (mode === this.mode) segment.setAttribute('selected', '');
        segment.textContent = labels[mode];
        control.appendChild(segment);
      });
      host.replaceChildren(control);
      control.addEventListener('blora-change', (event) => {
        const value = event.detail?.value;
        if (!value || value === this.mode) return;
        window.app?.navigateTo('bloraAgent', { agentMode: value });
      });
      // On first entry, mount the themed indicator before the next paint.
      document.dispatchEvent(new Event('crewrouter:glass-content'));
    },

    applyModeChrome() {
      const chatOptions = document.getElementById('baChatOptions');
      const optionsToggle = document.getElementById('baOptionsToggle');
      const size = document.getElementById('baImageSize');
      const input = document.getElementById('baInput');
      const title = document.getElementById('baHistoryTitle');
      const attach = document.getElementById('baAttachBtn');
      const link = document.getElementById('baLinkBtn');
      const runLocation = document.getElementById('baRunLocationGroup');
      const permissionGroup = document.getElementById('baPermissionGroup');
      const localContext = document.getElementById('baLocalContext');
      const contextButton = document.getElementById('baContextBtn');
      const contextPanel = document.getElementById('baContextPanel');
      const connectorManage = document.getElementById('baConnectorManage');
      const local = this.runLocation === 'local';
      const showOptions = this.mode === 'chat' && !local && this.optionsOpen === true;
      if (chatOptions) chatOptions.hidden = !showOptions;
      if (optionsToggle) {
        optionsToggle.hidden = this.mode !== 'chat' || local;
        optionsToggle.setAttribute('aria-expanded', String(showOptions));
        const optionsLabel = showOptions ? t('收起选项') : t('选项');
        optionsToggle.title = optionsLabel;
        optionsToggle.setAttribute('aria-label', optionsLabel);
        optionsToggle.dataset.active = showOptions ? 'true' : 'false';
      }
      if (contextButton) contextButton.hidden = this.mode !== 'chat';
      if (contextPanel && this.mode !== 'chat') {
        contextPanel.hidden = true;
        contextButton?.setAttribute('aria-expanded', 'false');
      }
      if (runLocation) runLocation.hidden = this.mode !== 'chat';
      if (localContext) localContext.hidden = this.mode !== 'chat' || !local;
      if (permissionGroup) permissionGroup.hidden = this.mode !== 'chat' || !local;
      if (connectorManage) connectorManage.hidden = this.mode !== 'chat';
      if (size) size.hidden = this.mode !== 'imagine';
      const allowFiles = this.mode === 'manage' || this.mode === 'chat';
      const photoActions = document.getElementById('baPhotoActions');
      if (photoActions) photoActions.hidden = !allowFiles;
      if (attach) attach.hidden = !allowFiles;
      if (link) link.hidden = this.mode !== 'manage';
      if (input) {
        input.placeholder = this.mode === 'imagine'
          ? t('描述要生成的图片')
          : (this.mode === 'manage'
            ? t('输入要求，点 + 添加附件')
            : t('发送消息'));
      }
      if (title) title.textContent = this.mode === 'chat' && this.runLocation === 'local' ? t('本机会话') : (this.mode === 'imagine' ? t('图片历史') : t('对话历史'));
      this.activeId = null;
      this.messages = [];
      this.pendingApproval = null;
      this.draftAttachments = [];
      this.threadAttachments = [];
      this.localContextVersion++;
      this.localThreadId = null;
      this.localSession = null;
      this.localRequestId = null;
      this.localEventAbort?.abort();
      this.localAssistant = '';
      this.localReasoning = '';
      this.currentRequestId = null;
      this.currentRunId = null;
      this.localApprovals = [];
      this.localInputs = [];
      this.localRecap = null;
      this.localPlan = null;
      this.recapOverride = null;
      this.pendingUserEchoes = [];
      this.syncPermissionSelect('auto');
      this.localInterrupted = null;
      this.localReviewReady = false;
      this.localSequence = 0;
      this.setStreaming(false);
      this.renderConnectorStatus();
      this.renderAttachments();
      this.syncComposerState();
      this.renderContextSummary();
    },

    async csrfHeaders(extra = {}) {
      if (window.app && typeof window.app._csrfHeaders === 'function') {
        try { return await window.app._csrfHeaders(extra); } catch (_) { return extra; }
      }
      return extra;
    },

    syncComposerState() {
      const composer = document.getElementById('baComposer');
      const input = document.getElementById('baInput');
      const empty = !input || !input.value;
      if (input) input.dataset.empty = String(empty);
      if (!composer) return;
      composer.dataset.empty = String(empty);
      composer.dataset.hasAttachments = String(Boolean((this.draftAttachments || []).length || this.uploads > 0));
      composer.dataset.streaming = String(Boolean(this.streaming));
    },

    formatBytes(bytes) {
      const value = Number(bytes || 0);
      if (value < 1024) return `${value} B`;
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
      return `${(value / 1024 / 1024).toFixed(1)} MiB`;
    },

    renderAttachments() {
      const host = document.getElementById('baAttachments');
      if (!host) {
        this.syncComposerState();
        return;
      }
      const items = this.draftAttachments || [];
      const uploading = this.uploads > 0
        ? `<span class="ba-attachment ba-attachment--uploading"><span class="ba-attachment__meta"><strong>${Dom.escapeHtml(t('上传中...'))}</strong><small>${this.uploads}</small></span></span>`
        : '';
      host.hidden = !items.length && !uploading;
      const kindLabel = { image: t('图片'), video: t('视频'), audio: t('音频') };
      setHTML(host, uploading + items.map(item => {
        const id = Number(item.id);
        const content = item.dataUrl || `/api/agent/manage/attachments/${id}/content`;
        const remove = `<button type="button" class="ba-attachment__remove" data-remove-attachment="${id}" aria-label="${Dom.escapeHtml(t('移除'))}">&times;</button>`;
        if (item.kind === 'image') {
          return `<span class="ba-attachment ba-attachment--media" data-attachment-id="${id}" title="${Dom.escapeHtml(item.filename || '')}">`
            + `<img class="ba-attachment__thumb" alt="${Dom.escapeHtml(item.filename || '')}" src="${Dom.escapeHtml(content)}">${remove}</span>`;
        }
        if (item.kind === 'video') {
          return `<span class="ba-attachment ba-attachment--media" data-attachment-id="${id}" title="${Dom.escapeHtml(item.filename || '')}">`
            + `<video class="ba-attachment__thumb" muted preload="metadata" src="${Dom.escapeHtml(content)}"></video>${remove}</span>`;
        }
        const label = kindLabel[item.kind] || (item.truncated ? t('已截断') : t('资料'));
        return `<span class="ba-attachment" data-attachment-id="${id}">`
          + `<span class="ba-attachment__meta"><strong>${Dom.escapeHtml(item.filename || '')}</strong>`
          + `<small>${Dom.escapeHtml(label)} · ${Dom.escapeHtml(this.formatBytes(item.bytes))}</small></span>`
          + `${remove}</span>`;
      }).join(''));
      this.syncComposerState();
    },

    collectAttachmentIds() {
      return (this.draftAttachments || []).map(item => Number(item.id)).filter(Number.isInteger);
    },

    readFileAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error(t('读取文件失败')));
        reader.readAsDataURL(file);
      });
    },

    isTextLikeFile(file) {
      if (!file) return false;
      if (/^text\//.test(file.type) || /(json|xml|yaml|csv|javascript|typescript)/.test(file.type || '')) return true;
      return /\.(txt|md|markdown|json|ya?ml|csv|tsv|log|xml|html?|css|js|jsx|ts|tsx|py|sh|sql|ini|conf|env)$/i.test(file.name || '');
    },

    async readLocalDraftAttachment(file) {
      const id = -((Date.now() * 1000) + Math.floor(Math.random() * 1000));
      const isImage = /^image\//.test(file.type);
      if (isImage) {
        const dataUrl = await this.readFileAsDataUrl(file);
        return { id, localOnly: true, kind: 'image', filename: file.name, mime: file.type, bytes: file.size, dataUrl };
      }
      if (this.isTextLikeFile(file)) {
        const raw = await file.text();
        const maxChars = 64 * 1024;
        const truncated = raw.length > maxChars;
        return {
          id,
          localOnly: true,
          kind: 'file',
          filename: file.name,
          mime: file.type || 'text/plain',
          bytes: file.size,
          textContent: truncated ? raw.slice(0, maxChars) : raw,
          truncated
        };
      }
      return {
        id,
        localOnly: true,
        kind: 'file',
        filename: file.name,
        mime: file.type || 'application/octet-stream',
        bytes: file.size,
        truncated: false
      };
    },

    dataUrlToBlob(dataUrl) {
      const match = /^data:([^;,]+)?;base64,(.*)$/s.exec(String(dataUrl || ''));
      if (!match) throw new Error(t('图片数据无效'));
      const binary = atob(match[2]);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return new Blob([bytes], { type: match[1] || 'image/png' });
    },

    async uploadLocalAttachments(threadId, attachments = []) {
      const images = (Array.isArray(attachments) ? attachments : [])
        .filter(item => item && item.kind === 'image' && item.dataUrl);
      if (!images.length) return [];
      const form = new FormData();
      for (const item of images) {
        const blob = this.dataUrlToBlob(item.dataUrl);
        form.append('files', blob, item.filename || 'image.png');
      }
      const response = await fetch(`/api/connectors/threads/${encodeURIComponent(threadId)}/attachments`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: await this.csrfHeaders(),
        body: form,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || t('图片上传失败'));
      const refs = Array.isArray(data.attachments) ? data.attachments : [];
      if (refs.length !== images.length) throw new Error(t('图片上传失败'));
      return refs;
    },

    async uploadFiles(fileList) {
      if (this.mode !== 'manage' && this.mode !== 'chat') return;
      const files = Array.from(fileList || []);
      if (!files.length) return;
      if ((this.draftAttachments?.length || 0) + files.length > 5) {
        this.appendError(t('一条消息最多附加 5 个附件'));
        return;
      }
      const total = files.reduce((sum, file) => sum + file.size, 0)
        + (this.draftAttachments || []).reduce((sum, item) => sum + Number(item.bytes || 0), 0);
      if (total > 48 * 1024 * 1024) {
        this.appendError(t('附件总大小不能超过 48 MiB'));
        return;
      }
      for (const file of files) {
        if (/^image\//.test(file.type) && file.size > 4 * 1024 * 1024) {
          this.appendError(t('单张图片不能超过 4 MiB'));
          return;
        }
        if (/^(video|audio)\//.test(file.type) && file.size > 16 * 1024 * 1024) {
          this.appendError(t('单个视频或音频不能超过 16 MiB'));
          return;
        }
        if (!/^(image|video|audio)\//.test(file.type) && file.size > 8 * 1024 * 1024) {
          this.appendError(t('单个文档不能超过 8 MiB'));
          return;
        }
      }
      if (this.mode === 'chat') {
        this.uploads += files.length;
        this.renderAttachments();
        try {
          const added = await Promise.all(files.map(file => this.readLocalDraftAttachment(file)));
          this.draftAttachments = [...(this.draftAttachments || []), ...added];
        } catch (error) {
          this.appendError(error.message || t('读取附件失败'));
        } finally {
          this.uploads = Math.max(0, this.uploads - files.length);
          this.renderAttachments();
        }
        return;
      }
      this.uploads += files.length;
      this.renderAttachments();
      try {
        const form = new FormData();
        files.forEach(file => form.append('files', file, file.name));
        if (this.activeId) form.append('thread_id', this.activeId);
        const response = await fetch('/api/agent/manage/attachments', {
          method: 'POST',
          credentials: 'same-origin',
          headers: await this.csrfHeaders(),
          body: form
        });
        if (response.status === 404) return this.showUnavailable();
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('附件上传失败'));
        const added = Array.isArray(data.attachments) ? data.attachments : [];
        this.draftAttachments = [...(this.draftAttachments || []), ...added];
        if (Array.isArray(data.errors) && data.errors.length) {
          this.appendError(data.errors.map(item => `${item.filename}: ${item.error}`).join('；'));
        }
      } catch (error) {
        this.appendError(error.message || t('附件上传失败'));
      } finally {
        this.uploads = Math.max(0, this.uploads - files.length);
        this.renderAttachments();
      }
    },

    async openLinkDialog() {
      if (this.mode !== 'manage') return;
      if (typeof Dialog === 'undefined') return;
      const modal = Dialog.showModal({
        title: t('添加链接'),
        width: 560,
        content: `<div class="form-group"><label for="baLinkUrl">${Dom.escapeHtml(t('资料链接'))}</label>`
          + `<input type="url" id="baLinkUrl" class="blora-input" placeholder="https://" autocomplete="off"></div>`
          + `<p id="baLinkStatus" role="status" aria-live="polite"></p>`,
        footer: `<button type="button" class="blora-button" data-variant="outline" data-link-cancel>${Dom.escapeHtml(t('取消'))}</button>`
          + `<button type="button" class="blora-button" data-variant="primary" data-link-save>${Dom.escapeHtml(t('抓取链接'))}</button>`
      });
      const element = modal.element;
      const input = element.querySelector('#baLinkUrl');
      const status = element.querySelector('#baLinkStatus');
      const save = element.querySelector('[data-link-save]');
      const close = () => element.close('cancel');
      element.querySelector('[data-link-cancel]')?.addEventListener('click', close);
      const submit = async () => {
        const url = (input?.value || '').trim();
        if (!/^https?:\/\//i.test(url)) {
          if (status) status.textContent = t('请输入 http(s) 链接');
          return;
        }
        save.disabled = true;
        if (status) status.textContent = t('正在抓取链接...');
        try {
          const response = await fetch('/api/agent/manage/attachments/url', {
            method: 'POST',
            credentials: 'same-origin',
            headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ url, thread_id: this.activeId || undefined })
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || t('抓取链接失败'));
          if (data.attachment) {
            this.draftAttachments = [...(this.draftAttachments || []), data.attachment];
            this.renderAttachments();
          }
          element.close('saved');
        } catch (error) {
          if (status) status.textContent = error.message || t('抓取链接失败');
          save.disabled = false;
        }
      };
      save?.addEventListener('click', submit);
      input?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); submit(); }
      });
      setTimeout(() => input?.focus(), 0);
    },

    async removeAttachment(id) {
      const target = (this.draftAttachments || []).find(item => Number(item.id) === Number(id));
      this.draftAttachments = (this.draftAttachments || []).filter(item => Number(item.id) !== Number(id));
      this.renderAttachments();
      if (!target || target.localOnly) return;
      const query = this.activeId ? `?thread_id=${encodeURIComponent(this.activeId)}` : '';
      fetch(`/api/agent/manage/attachments/${Number(id)}${query}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: await this.csrfHeaders()
      }).catch(() => {});
    },

    referenceAttachment(id) {
      const sources = [
        ...(this.threadAttachments || []),
        ...(this.messages || []).flatMap(message => (Array.isArray(message.attachments) ? message.attachments : []))
      ];
      const found = sources.find(item => Number(item.id) === Number(id));
      if (!found) return;
      if ((this.draftAttachments || []).some(item => Number(item.id) === Number(id))) return;
      if ((this.draftAttachments || []).length >= 5) {
        this.appendError(t('一条消息最多附加 5 个附件'));
        return;
      }
      this.draftAttachments = [...(this.draftAttachments || []), found];
      this.renderAttachments();
    },

    connectorImageUrl(path) {
      if (!this.localThreadId || !isSafeWorkspaceImagePath(path)) return '';
      return `/api/connectors/threads/${encodeURIComponent(this.localThreadId)}/files/image?path=${encodeURIComponent(path)}`;
    },

    previewableImageUrl(item) {
      if (!item || (item.kind !== 'image' && !/^image\//.test(item.mime || ''))) return '';
      if (typeof item.dataUrl === 'string'
        && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\r\n]+$/.test(item.dataUrl)) return item.dataUrl;
      return isSafeWorkspaceImagePath(item.path) ? this.connectorImageUrl(item.path) : '';
    },

    messageImageGallery(attachments, text) {
      const images = [];
      const seen = new Set();
      const push = (url, label) => {
        if (!url || seen.has(url)) return;
        seen.add(url);
        images.push({ url, label: label || t('图片') });
      };
      for (const item of Array.isArray(attachments) ? attachments : []) {
        push(this.previewableImageUrl(item), item?.filename || item?.name || '');
      }
      for (const path of extractWorkspaceImagePaths(text)) {
        push(this.connectorImageUrl(path), path.split('/').pop());
      }
      const list = images.slice(0, 16);
      if (!list.length) return '';
      return `<div class="ba-remote-images">${list.map(entry => `<a class="ba-remote-image" href="${Dom.escapeHtml(entry.url)}" target="_blank" rel="noopener noreferrer" title="${Dom.escapeHtml(entry.label)}">`
        + `<img class="ba-remote-image__img" src="${Dom.escapeHtml(entry.url)}" alt="${Dom.escapeHtml(entry.label)}" loading="lazy">`
        + `<span class="ba-remote-image__label">${Dom.escapeHtml(entry.label)}</span></a>`).join('')}</div>`;
    },

    messageAttachmentsHtml(attachments) {
      if (!Array.isArray(attachments) || !attachments.length) return '';
      return `<div class="ba-message-attachments">${attachments.map(item => {
        const id = Number(item.id);
        const label = item.filename || `#${id}`;
        const preview = this.previewableImageUrl(item);
        if (preview) {
          return `<a class="ba-message-attachment ba-message-attachment--image" href="${Dom.escapeHtml(preview)}" target="_blank" rel="noopener noreferrer" title="${Dom.escapeHtml(label)}">`
            + `<img class="ba-message-attachment__thumb" src="${Dom.escapeHtml(preview)}" alt="${Dom.escapeHtml(label)}" loading="lazy">`
            + '</a>';
        }
        const canReference = this.mode === 'manage' && Number.isInteger(id);
        return `<span class="ba-message-attachment">${Dom.escapeHtml(label)}`
          + (canReference ? ` <button type="button" class="ba-message-attachment__ref" data-reference-attachment="${id}">${Dom.escapeHtml(t('重新引用'))}</button>` : '')
          + '</span>';
      }).join('')}</div>`;
    },

    async loadModels() {
      try {
        const response = await fetch('/api/user/models', { credentials: 'same-origin' });
        if (response.status === 404) {
          this.showUnavailable();
          return;
        }
        const data = response.ok ? await response.json() : [];
        this.models = Array.isArray(data) ? data : [];
      } catch (_) {
        this.models = [];
      }
      this.renderModelSelect();
    },

    _getModelsIndex() {
      const models = Array.isArray(this.models) ? this.models : [];
      const cached = this._modelsIndexCache;
      if (cached && cached.source === models && cached.length === models.length) return cached;
      const byId = new Map();
      const chat = [];
      const image = [];
      for (const model of models) {
        if (!model) continue;
        const id = model.id;
        if (id != null && id !== '') {
          const key = String(id);
          if (!byId.has(key)) byId.set(key, model);
        }
        if (model.output_kind === 'image') image.push(model);
        else chat.push(model);
      }
      this._modelsIndexCache = { source: models, length: models.length, byId, chat, image };
      return this._modelsIndexCache;
    },

    _getModelById(id) {
      if (id == null || id === '') return null;
      return this._getModelsIndex().byId.get(String(id)) || null;
    },

    modelsForMode() {
      const cache = this._getModelsIndex();
      return this.mode === 'imagine' ? cache.image : cache.chat;
    },

    renderModelSelect() {
      const models = this.modelsForMode();
      const previous = this.selectedModel();
      const previousModel = this._getModelById(previous);
      const previousAvailable = previousModel && (this.mode === 'imagine'
        ? previousModel.output_kind === 'image'
        : previousModel.output_kind !== 'image');
      this.setModel(previousAvailable ? previous : models[0]?.id || '');
    },

    setModel(id) {
      const input = document.getElementById('baModel');
      const button = document.getElementById('baModelPicker');
      if (input) input.value = id || '';
      const model = this._getModelById(id);
      if (button) {
        const label = model?.name || id || t(this.mode === 'imagine' ? t('还没有图像模型') : t('暂无可用模型'));
        let labelEl = button.querySelector('.ba-model-picker-label');
        let iconEl = button.querySelector('.ba-model-series-icon');
        if (!labelEl) {
          iconEl?.remove();
          iconEl = null;
          setHTML(button, '<span class="ba-model-picker-label"></span>');
          labelEl = button.querySelector('.ba-model-picker-label');
        }
        if (labelEl && labelEl.textContent !== label) labelEl.textContent = label;
        const iconUrl = model
          ? safeSeriesIconUrl(window.ModelIcon?.resolveModelIconUrl(model, { fallback: true }))
            || safeSeriesIconUrl(window.ModelIcon?.GENERIC_MODEL_ICON)
            || '/icons/series/generic-model.svg'
          : '';
        if (button._crModelIconUrl !== iconUrl) {
          if (!iconUrl) {
            iconEl?.remove();
          } else if (iconEl) {
            iconEl.dataset.usedGenericFallback = '';
            iconEl.src = iconUrl;
          } else if (labelEl) {
            iconEl = document.createElement('img');
            iconEl.className = 'ba-model-series-icon';
            iconEl.alt = '';
            iconEl.addEventListener('error', () => {
              if (window.ModelIcon?.handleImageError) {
                window.ModelIcon.handleImageError(iconEl);
                return;
              }
              if (iconEl.dataset.usedGenericFallback === '1') {
                iconEl.remove();
                return;
              }
              iconEl.dataset.usedGenericFallback = '1';
              iconEl.src = window.ModelIcon?.GENERIC_MODEL_ICON || '/icons/series/generic-model.svg';
            });
            iconEl.src = iconUrl;
            button.insertBefore(iconEl, labelEl);
          }
          button._crModelIconUrl = iconUrl;
        }
        button.disabled = !this.modelsForMode().length;
      }
      this.applyThinkingControls();
    },

    async openModelLibrary() {
      if (this.modelLibraryDialog || this._modelLibraryOpening) return;
      this._modelLibraryOpening = true;
      try {
        await customElements.whenDefined('blora-dialog');
      } finally {
        this._modelLibraryOpening = false;
      }
      if (this.modelLibraryDialog) return;
      const escape = Dom.escapeHtml;
      const modal = Dialog.showModal({
        title: t('模型库'),
        content: `<div class="ba-model-library"><div id="baModelLibraryFilterHost"></div><div class="ba-model-library-list" data-model-list></div></div>`,
        width: 960
      });
      this.modelLibraryDialog = modal.element;
      modal.element.classList.add('ba-model-library-dialog');
      const list = modal.element.querySelector('[data-model-list]');
      const filterHost = modal.element.querySelector('#baModelLibraryFilterHost');

      const allModels = this.modelsForMode();
      const cachedSearch = this._modelLibrarySearchCache;
      let modelSearchIndex = cachedSearch && cachedSearch.source === allModels && cachedSearch.length === allModels.length
        ? cachedSearch.index
        : null;
      if (!modelSearchIndex) {
        modelSearchIndex = new Map(allModels.map(model => {
          const provider = model.provider_name || model.provider || '';
          return [model, `${model.name || ''} ${model.id ?? ''} ${provider} ${model.team_name || ''}`.toLowerCase()];
        }));
        this._modelLibrarySearchCache = { source: allModels, length: allModels.length, index: modelSearchIndex };
      }
      const providerSet = new Set();
      const teamSet = new Set();
      for (const model of allModels) {
        const provider = model.provider_name || model.provider;
        if (provider) providerSet.add(provider);
        if (model.team_name) teamSet.add(model.team_name);
      }
      const providers = [...providerSet].sort();
      const teams = [...teamSet].sort();
      const passLabel = t('通过');
      const iconCache = new Map();
      const cardIconHtml = (model) => {
        const raw = String(window.ModelIcon?.resolveModelIconUrl(model) || model?.series_icon_url || '');
        if (!iconCache.has(raw)) iconCache.set(raw, modelSeriesIconHtml(model, escape));
        return iconCache.get(raw);
      };
      const cardHtml = (model, selectedId) => {
        const price = model.input_price_per_1k_tokens != null ? `¥${model.input_price_per_1k_tokens}/1K` : '';
        const okBadge = model.test_ok === true
          ? `<span class="blora-tag" data-variant="success">${model.test_latency_ms != null ? `${model.test_latency_ms}ms` : passLabel}</span>`
          : '';
        return `<button type="button" class="blora-card ba-model-card" data-model-id="${escape(String(model.id))}" aria-pressed="${String(model.id) === selectedId}"><strong class="ba-model-title">${cardIconHtml(model)}<span class="ba-model-title-text">${escape(model.name || String(model.id))}</span></strong><span>${escape(model.provider_name || model.provider || '')}</span>${model.team_name ? `<span>${escape(model.team_name)}</span>` : ''}${price ? `<small>${escape(price)}</small>` : ''}${okBadge}</button>`;
      };
      const compactViewport = typeof window.matchMedia === 'function'
        && window.matchMedia('(max-width: 430px)').matches;
      let renderToken = 0;
      let loadMoreObserver = null;
      let loadMoreEl = null;
      let loadMoreScrollHandler = null;

      const disconnectLoadMore = () => {
        loadMoreObserver?.disconnect?.();
        loadMoreObserver = null;
        if (loadMoreScrollHandler) {
          list.removeEventListener('scroll', loadMoreScrollHandler);
          loadMoreScrollHandler = null;
        }
        loadMoreEl?.remove?.();
        loadMoreEl = null;
      };

      const appendModels = (slice, selectedId) => {
        const html = slice.map(model => cardHtml(model, selectedId)).join('');
        if (html) list.insertAdjacentHTML('beforeend', html);
      };

      const replaceModels = (slice, selectedId) => {
        setHTML(list, slice.map(model => cardHtml(model, selectedId)).join(''));
        list.scrollTop = 0;
      };

      const createLoadMore = (getMore, selectedId, token, hasMore) => {
        disconnectLoadMore();
        const more = document.createElement('div');
        more.className = 'ba-model-load-more';
        more.dataset.loadMore = '';
        more.setAttribute('aria-hidden', 'true');
        list.appendChild(more);
        loadMoreEl = more;
        let loading = false;
        const loadNextPage = () => {
          if (loading || token !== renderToken || !modal.element.isConnected) return;
          loading = true;
          const slice = getMore();
          if (!slice.length) {
            disconnectLoadMore();
            return;
          }
          more.remove();
          if (watchLayout) replaceModels(slice, selectedId);
          else appendModels(slice, selectedId);
          if (hasMore()) {
            list.appendChild(more);
            if (loadMoreObserver) {
              loadMoreObserver.unobserve(more);
              loadMoreObserver.observe(more);
            }
          } else {
            disconnectLoadMore();
          }
          loading = false;
        };
        if (typeof IntersectionObserver === 'function') {
          loadMoreObserver = new IntersectionObserver((entries) => {
            if (entries.some(entry => entry.isIntersecting)) loadNextPage();
          }, { root: list, rootMargin: '240px 0px 240px 0px' });
          loadMoreObserver.observe(more);
        } else {
          const onScroll = () => {
            if (!modal.element.isConnected || !loadMoreEl) return;
            if (list.scrollTop + list.clientHeight >= list.scrollHeight - 240) loadNextPage();
          };
          loadMoreScrollHandler = onScroll;
          list.addEventListener('scroll', onScroll, { passive: true });
        }
        return more;
      };

      const renderVisibleModels = (models, selectedId, token, chunkSize) => {
        if (!models.length) {
          disconnectLoadMore();
          setHTML(list, `<p role="status">${t('暂无可用模型')}</p>`);
          return false;
        }
        const slice = models.slice(0, chunkSize);
        setHTML(list, slice.map(model => cardHtml(model, selectedId)).join(''));
        if (slice.length >= models.length) return true;
        let index = slice.length;
        createLoadMore(() => {
          const nextEnd = Math.min(index + chunkSize, models.length);
          const result = models.slice(index, nextEnd);
          index = nextEnd;
          return result;
        }, selectedId, token, () => index < models.length);
        return true;
      };

      const render = (state) => {
        const st = state || filterBar?.getState?.() || {};
        const chunkSize = watchLayout
          ? WATCH_LIST_PAGE_SIZE
          : (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 430px)').matches ? 40 : 140);
        const keyword = (st.q || '').trim().toLowerCase();
        const provider = st.provider || '';
        const team = st.team || '';
        const freeOnly = st.free === '1';
        const thinkingOnly = st.thinking === '1';
        const sort = st.sort || 'default';

        let models = allModels.filter(model => {
          if (keyword && !(modelSearchIndex.get(model) || '').includes(keyword)) return false;
          if (provider && (model.provider_name || model.provider) !== provider) return false;
          if (team && model.team_name !== team) return false;
          if (freeOnly && ((Number(model.input_price_per_1k_tokens) || 0) > 0 || (Number(model.output_price_per_1k_tokens) || 0) > 0)) return false;
          if (thinkingOnly && !this.thinking?.[model.id]?.supports_thinking) return false;
          return true;
        });

        if (sort === 'name_asc') models = [...models].sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
        else if (sort === 'price_asc') models = [...models].sort((a, b) => (Number(a.input_price_per_1k_tokens || 0) - Number(b.input_price_per_1k_tokens || 0)));
        else if (sort === 'price_desc') models = [...models].sort((a, b) => (Number(b.input_price_per_1k_tokens || 0) - Number(a.input_price_per_1k_tokens || 0)));

        disconnectLoadMore();
        list.scrollTop = 0;
        const token = ++renderToken;
        filterBar?.setResultCount(`${models.length} / ${allModels.length} ${t('个模型')}`);
        if (!models.length) {
          setHTML(list, `<p role="status">${t('暂无可用模型')}</p>`);
          return;
        }
        const selectedId = this.selectedModel();
        renderVisibleModels(models, selectedId, token, chunkSize);
      };

      list.addEventListener('click', (event) => {
        const card = event.target?.closest?.('.ba-model-card[data-model-id]');
        if (!card || !list.contains(card)) return;
        this.setModel(card.dataset.modelId);
        modal.element.close('api');
      });

      let filterBar = null;

      if (filterHost && typeof window.PageFilterBar === 'function') {
        filterBar = new window.PageFilterBar({
          container: filterHost,
          t: (k) => t(k),
          sticky: false,
          compact: true,
          searchLabel: '搜索模型',
          searchPlaceholder: '搜索模型、供应商、Team...',
          searchDebounceMs: 0,
          defaults: { q: '', provider: '', team: '', free: '', thinking: '', sort: 'default' },
          labels: { provider: '供应商', team: 'Team', free: '价格', thinking: '能力' },
          quickChips: [
            { id: 'ba-free', key: 'free', value: '1', label: '免费模型', groupLabel: '价格' },
            { id: 'ba-think', key: 'thinking', value: '1', label: '支持思考', groupLabel: '能力', visible: () => this.mode !== 'imagine' }
          ],
          sortOptions: [
            { value: 'default', label: '默认排序' },
            { value: 'name_asc', label: '名称 A-Z' },
            { value: 'price_asc', label: '价格低→高' },
            { value: 'price_desc', label: '价格高→低' }
          ],
          advancedFields: [
            { key: 'provider', label: '供应商', allLabel: '全部供应商' },
            { key: 'team', label: 'Team', allLabel: '全部 Team', visible: () => teams.length > 1 }
          ],
          onChange: (st) => render(st)
        });
        filterBar.mount();
        filterBar.setOptions('provider', providers.map(p => ({ value: p, label: p })));
        filterBar.setOptions('team', teams.map(tm => ({ value: tm, label: tm })));
      }

      modal.promise.finally(() => {
        renderToken += 1;
        disconnectLoadMore();
        filterBar?.destroy?.();
        this.modelLibraryDialog = null;
        document.body.classList.remove('ba-model-library-active');
        document.getElementById('baModelPicker')?.focus();
      });
      const renderForViewport = () => render();
      const compactViewportQuery = typeof window.matchMedia === 'function'
        ? window.matchMedia('(max-width: 430px)')
        : null;
      watchScrollerQuery?.addEventListener?.('change', renderForViewport, { passive: true });
      compactViewportQuery?.addEventListener?.('change', renderForViewport, { passive: true });
      modal.promise.finally(() => {
        watchScrollerQuery?.removeEventListener?.('change', renderForViewport);
        compactViewportQuery?.removeEventListener?.('change', renderForViewport);
      });
      document.body.classList.add('ba-model-library-active');
      render();
      if (!compactViewport) filterHost?.querySelector('[data-ml-filter="q"]')?.focus();
    },

    async loadThinking() {
      try {
        const response = await fetch('/api/playground/thinking-capabilities', { credentials: 'same-origin' });
        this.thinking = response.ok ? await response.json() : {};
      } catch (_) {
        this.thinking = {};
      }
      this.applyThinkingControls();
    },

    applyThinkingControls() {
      const modelId = document.getElementById('baModel')?.value || '';
      const caps = this.thinking[modelId] || {};
      const thinking = document.getElementById('baThinkingWrap');
      const reasoning = document.getElementById('baReasoningWrap');
      if (thinking) thinking.hidden = this.mode !== 'chat' || !caps.supportsThinking;
      if (reasoning) reasoning.hidden = this.mode !== 'chat' || !caps.supportsThinkingBudget;
    },

    async loadBalance() {
      try {
        const response = await fetch('/api/user/balance', { credentials: 'same-origin' });
        const data = response.ok ? await response.json() : {};
        const label = document.getElementById('baBalance');
        if (label) label.textContent = `${Number(data.balance || 0).toFixed(0)} ${t('积分')}`;
      } catch (_) { /* 余额显示保持上次的值 */ }
    },

    connectorById(id) {
      return (this.connectors || []).find(item => item.id === id) || null;
    },

    async loadConnectors(background = false) {
      const previous = this.connectors;
      try {
        const response = await fetch('/api/connectors', { credentials: 'same-origin' });
        if (background && !response.ok) return;
        const connectors = response.ok ? await response.json() : [];
        if (background && (previous !== this.connectors || !Array.isArray(connectors))) return;
        if (background && JSON.stringify(previous) === JSON.stringify(connectors)) return true;
        this.connectors = connectors;
      } catch (_) {
        if (background) return;
        this.connectors = [];
      }
      if (!Array.isArray(this.connectors)) this.connectors = [];
      const active = this.connectors.filter(item => item.status === 'active');
      if (this.connectorId && !active.some(item => item.id === this.connectorId)) {
        this.connectorId = null;
        this.runLocation = 'cloud';
      }
      if (!this.connectorId) this.connectorId = active.find(item => item.online)?.id || active[0]?.id || null;
      this.renderRunLocation();
      this.renderConnectorStatus();
      return true;
    },

    renderRunLocation() {
      const select = document.getElementById('baRunLocation');
      if (!select) return;
      const active = this.connectors.filter(item => item.status === 'active');
      select.replaceChildren();
      const cloud = document.createElement('blora-option');
      cloud.setAttribute('value', 'cloud');
      cloud.textContent = t('云端');
      select.appendChild(cloud);
      active.forEach(connector => {
        const option = document.createElement('blora-option');
        option.setAttribute('value', `local:${connector.id}`);
        option.textContent = `${t('我的电脑 ·')} ${connector.name}${connector.online ? '' : t('（离线）')}`;
        select.appendChild(option);
      });
      const value = this.runLocation === 'local' && this.connectorId ? `local:${this.connectorId}` : 'cloud';
      select.setAttribute('value', value);
      select.value = value;
      this.renderContextSummary();
    },

    restoreRunLocation() {
      try {
        if (this.mode !== 'chat') return;
        if (localStorage.getItem('baRunLocation') !== 'local') return;
        const connectorId = localStorage.getItem('baConnectorId');
        const connector = connectorId ? this.connectorById(connectorId) : null;
        if (!connector || connector.status !== 'active') return;
        this.runLocation = 'local';
        this.connectorId = connectorId;
        this.renderRunLocation();
        this.renderConnectorStatus();
      } catch (_) {}
    },

    persistRunLocation() {
      try {
        localStorage.setItem('baRunLocation', this.runLocation);
        if (this.connectorId) localStorage.setItem('baConnectorId', this.connectorId);
        else localStorage.removeItem('baConnectorId');
      } catch (_) {}
    },

    async selectRunLocation(value) {
      const local = String(value || '').startsWith('local:');
      const nextConnectorId = local ? String(value).slice(6) : null;
      if (nextConnectorId && !this.connectorById(nextConnectorId)) return this.renderRunLocation();
      this.localContextVersion++;
      this.localSession = null;
      this.runLocation = local ? 'local' : 'cloud';
      this.connectorId = nextConnectorId;
      this.persistRunLocation();
      this.applyModeChrome();
      this.stopLocalEvents();
      this.setStreaming(false);
      this.activeId = null;
      this.messages = [];
      this.pendingApproval = null;
      this.localThreadId = null;
      this.localRequestId = null;
      this.localAssistant = '';
      this.localReasoning = '';
      this.localApprovals = [];
      this.localInputs = [];
      this.localRecap = null;
      this.localPlan = null;
      this.recapOverride = null;
      this.pendingUserEchoes = [];
      this.syncPermissionSelect('auto');
      this.localInterrupted = null;
      this.localReviewReady = false;
      this.localStopped = false;
      this.localSequence = 0;
      const title = document.getElementById('baHistoryTitle');
      if (title) title.textContent = local ? t('本机会话') : t('对话历史');
      this.renderRunLocation();
      this.renderConnectorStatus();
      await this.loadWorkspaces();
      this.renderAgentMode();
      await this.loadHistory();
      this.renderThread();
    },

    async refreshConnectorLocation() {
      await this.loadConnectors();
      this.renderRunLocation();
      this.renderConnectorStatus();
      await this.loadWorkspaces();
      this.renderAgentMode();
    },

    syncRightPanel() {
      const connector = this.connectorById(this.connectorId);
      const local = this.mode === 'chat' && this.runLocation === 'local';
      window.BaRightPanel?.sync(this, local && connector?.online ? connector : null, this.localSession, local);
    },

    saveRecapChoice() {
      if (!this.localThreadId || this.recapOverride == null) return;
      try { localStorage.setItem(`baRecap:${this.connectorId}:${this.localThreadId}`, String(this.recapOverride)); } catch (_) {}
    },

    renderRecapChoice() {
      const label = document.getElementById('baRecapSetting');
      if (!label) return;
      label.hidden = !this.connectorById(this.connectorId)?.supportsRecap;
      document.getElementById('baRecap').checked = this.recapOverride !== false;
    },

    renderConnectorStatus() {
      this.renderRecapChoice();
      this.syncRightPanel();
      const host = document.getElementById('baConnectorStatus');
      const toggle = document.getElementById('baDaemonToggle');
      const panel = document.getElementById('baDaemonPanel');
      const showDaemon = this.mode === 'chat' && this.runLocation === 'local' && !!this.connectorId;
      if (toggle) toggle.hidden = !showDaemon;
      if (!showDaemon) this.hideDaemonPanel();
      else if (panel && !panel.hidden && panel.dataset.connectorId && panel.dataset.connectorId !== this.connectorId) this.hideDaemonPanel();
      if (!host) return;
      const connector = this.connectorById(this.connectorId);
      if (!showDaemon || (connector?.online && connector.supportsModelPin !== false && !this.localInterrupted)) {
        if (host._crFadeTimer) { clearTimeout(host._crFadeTimer); host._crFadeTimer = null; }
        host.classList.remove('cr-fade-out', 'cr-fade-in');
        host.hidden = true;
        host.replaceChildren();
        return;
      }
      const wasHidden = host.hidden;
      host.hidden = false;
      host.dataset.tone = connector?.online ? 'normal' : 'danger';
      let text = '';
      if (!connector) text = t('连接器已被移除或撤销。');
      else if (this.localInterrupted && this.localReviewReady) text = t('已记录人工核查。连接器恢复在线后可继续运行。');
      else if (this.localInterrupted) text = t('上次运行已中断，请人工核查本地状态后继续。');
      else if (!connector.online) text = `${connector.name} ${t('当前离线。进行中的运行会标记为中断，请人工核查后再继续。')}`;
      else if (connector.supportsModelPin === false) text = `${connector.name} ${t('已连接，但连接器版本过旧，模型切换不会生效；请重启或升级本机 Blora。')}`;
      if (wasHidden) {
        if (host._crFadeTimer) { clearTimeout(host._crFadeTimer); host._crFadeTimer = null; }
        host.textContent = text;
        this.fadeInElement(host);
      } else {
        this.setFadeText(host, text);
      }
    },

    toggleDaemonPanel() {
      const panel = document.getElementById('baDaemonPanel');
      if (!panel) return;
      if (!panel.hidden) { this.hideDaemonPanel(); return; }
      this.refreshDaemonStatus().catch(() => {});
    },

    hideDaemonPanel() {
      const panel = document.getElementById('baDaemonPanel');
      document.getElementById('baDaemonToggle')?.setAttribute('aria-expanded', 'false');
      if (!panel) return;
      if (this.daemonCloseTimer) { clearTimeout(this.daemonCloseTimer); this.daemonCloseTimer = null; }
      if (panel.hidden) {
        panel.replaceChildren();
        delete panel.dataset.connectorId;
        return;
      }
      panel.classList.remove('cr-fade-in');
      panel.classList.add('cr-fade-out');
      this.daemonCloseTimer = setTimeout(() => {
        this.daemonCloseTimer = null;
        panel.hidden = true;
        panel.classList.remove('cr-fade-out');
        panel.replaceChildren();
        delete panel.dataset.connectorId;
      }, 120);
    },

    async refreshDaemonStatus() {
      const panel = document.getElementById('baDaemonPanel');
      const connector = this.connectorById(this.connectorId);
      if (!panel || !connector) return;
      if (this.daemonCloseTimer) { clearTimeout(this.daemonCloseTimer); this.daemonCloseTimer = null; }
      panel.classList.remove('cr-fade-out');
      panel.hidden = false;
      panel.dataset.connectorId = connector.id;
      document.getElementById('baDaemonToggle')?.setAttribute('aria-expanded', 'true');
      panel.innerHTML = `<div class="ba-daemon__muted">${t('正在读取 daemon 状态…')}</div>`;
      this.fadeInElement(panel);
      try {
        const response = await fetch(`/api/connectors/${encodeURIComponent(connector.id)}/daemon`, { credentials: 'same-origin' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          const failure = new Error(data.message || data.error || `HTTP ${response.status}`);
          failure.code = data.code || '';
          throw failure;
        }
        this.renderDaemonPanel(connector, data);
      } catch (error) {
        const stale = /unsupported|capability|过旧/i.test(`${error.message || ''} ${error.code || ''}`);
        panel.innerHTML = `<div class="ba-daemon__head"><strong>${Dom.escapeHtml(connector.name || t('本机 daemon'))}</strong><span class="ba-daemon__state" data-tone="danger">${t('不可用')}</span><span class="ba-daemon__spacer"></span><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-daemon-refresh>${t('刷新')}</button><button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-daemon-close>${t('收起')}</button></div>`
          + `<div class="ba-daemon__muted">${stale ? t('连接器版本过旧，升级并重启本机 Blora 后可读取 daemon 状态。') : t('读取 daemon 状态失败')}: ${Dom.escapeHtml(String(error.message || error))}</div>`;
        this.fadeInElement(panel);
      }
    },

    renderDaemonPanel(connector, data) {
      const panel = document.getElementById('baDaemonPanel');
      if (!panel) return;
      const esc = Dom.escapeHtml;
      const connected = data.connector?.connected === true;
      const stateText = connected ? t('在线') : t('离线');
      const tone = connected ? 'normal' : 'danger';
      const uptime = this.formatUptime(Number(data.uptimeMs || 0));
      const total = Number(data.sessions?.total || 0);
      const running = Number(data.sessions?.running || 0);
      const version = data.version ? `v${esc(String(data.version))}` : '-';
      const pid = Number(data.pid || 0) || '-';
      const connectorState = data.connector?.state ? esc(String(data.connector.state)) : '-';
      const lastHeartbeat = data.connector?.lastHeartbeatAt ? esc(String(data.connector.lastHeartbeatAt)) : '-';
      const lastError = data.connector?.lastError ? esc(String(data.connector.lastError)) : '';
      const replaced = data.binaryReplaced === true
        ? `<div class="ba-daemon__warn">${t('磁盘上的 Blora 二进制已更新，当前 daemon 仍在运行旧版本，重启后生效。')}</div>`
        : '';
      const errorRow = lastError ? `<span>${t('最近错误')}</span><span class="ba-daemon__error">${lastError}</span>` : '';
      panel.innerHTML = `<div class="ba-daemon__head"><strong>${esc(connector.name || data.connector?.name || t('本机 daemon'))}</strong><span class="ba-daemon__state" data-tone="${tone}">${stateText}</span><span class="ba-daemon__spacer"></span><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-daemon-refresh>${t('刷新')}</button><button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-daemon-close>${t('收起')}</button></div>`
        + replaced
        + `<div class="ba-daemon__grid">`
        + `<span>${t('版本')}</span><span>${version} · PID ${esc(String(pid))}</span>`
        + `<span>${t('运行时长')}</span><span>${esc(uptime)}</span>`
        + `<span>${t('活跃运行')}</span><span>${running} · ${t('会话总数')} ${total}</span>`
        + `<span>${t('连接状态')}</span><span>${connectorState} · ${t('最后心跳')} ${lastHeartbeat}</span>`
        + errorRow
        + `</div>`;
      this.fadeInElement(panel);
    },

    formatUptime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '-';
      const totalSeconds = Math.floor(ms / 1000);
      const days = Math.floor(totalSeconds / 86400);
      const hours = Math.floor((totalSeconds % 86400) / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      if (days) return `${days}d ${hours}h ${minutes}m`;
      if (hours) return `${hours}h ${minutes}m`;
      if (minutes) return `${minutes}m ${seconds}s`;
      return `${seconds}s`;
    },

    async openConnectorManager() {
      if (typeof Dialog === 'undefined') return;
      const escape = Dom.escapeHtml;
      const scope = 'connector.manage';
      const defaultName = navigator.platform || 'my-computer';
      const modal = Dialog.showModal({
        title: t('本地连接器'),
        width: 720,
        content: `<div class="ba-connector-management">
          <div class="ba-devices-bar">
            <strong data-device-count></strong>
            <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-refresh-devices>${t('刷新')}</button>
            <button type="button" class="blora-button" data-variant="primary" data-size="sm" data-add-device aria-expanded="false">${t('添加设备')}</button>
          </div>
          <div class="ba-connector-pairing__head">
            <span class="ba-connector-sudo" data-sudo-state></span>
            <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-sudo-exit hidden>${t('退出 sudo')}</button>
          </div>
          <div role="status" data-device-feedback></div>
          <div class="ba-connector-pairing" hidden>
            <p data-pairing-hint>${t('生成配对码前需要完成一次二次验证。')}</p>
            <div class="form-group">
              <label for="baConnectorName">${t('设备名称')}</label>
              <input id="baConnectorName" class="blora-input input" maxlength="100" autocomplete="off" value="${escape(defaultName)}">
            </div>
            <button type="button" class="blora-button" data-variant="primary" data-generate-pairing>${t('生成配对码')}</button>
            <div data-pairing-result></div>
          </div>
          <div class="ba-connector-list" data-connector-list></div>
        </div>`,
        footer: `<button type="button" class="blora-button" data-variant="outline" data-connector-close>${t('关闭')}</button>`,
      });
      const element = modal.element;
      const list = element.querySelector('[data-connector-list]');
      const resultHost = () => element.querySelector('[data-pairing-result]');
      let sudoInfo = { active: false, methods: [] };
      let sudoTimer = null;
      let resultTimer = null;
      let statusTimer = null;
      let closed = false;
      const clearTimers = () => {
        closed = true;
        for (const timer of [sudoTimer, resultTimer, statusTimer]) if (timer) clearInterval(timer);
        sudoTimer = null;
        resultTimer = null;
        statusTimer = null;
      };
      element.addEventListener('blora-close', clearTimers, { once: true });
      element.querySelector('[data-connector-close]')?.addEventListener('click', () => element.close('close'));

      const pairing = element.querySelector('.ba-connector-pairing');
      const add = element.querySelector('[data-add-device]');
      const feedback = element.querySelector('[data-device-feedback]');
      const showForm = open => {
        pairing.hidden = !open;
        add.setAttribute('aria-expanded', String(open));
        add.textContent = open ? t('收起配对') : t('添加设备');
      };
      add.onclick = () => {
        showForm(pairing.hidden);
        if (!pairing.hidden) element.querySelector('#baConnectorName').select();
      };
      const render = () => {
        const devices = this.connectors.filter(device => device.status === 'active');
        const current = device => this.runLocation === 'local' && device.id === this.connectorId;
        const rank = device => current(device) ? 0 : device.online ? 1 : 2;
        devices.sort((a, b) => rank(a) - rank(b));
        element.querySelector('[data-device-count]').textContent = `${t('在线')} ${devices.filter(d => d.online).length} / ${devices.length}`;
        if (!devices.length) {
          setHTML(list, `<p>${t('暂无已配对设备')}</p>`);
          return;
        }
        setHTML(list, devices.map(connector => {
          const rotation = connector.rotationPending
            ? `<small class="ba-connector-rotation" data-rotation-expires="${Number(new Date(connector.rotationExpiresAt).getTime()) || ''}">${t('等待新设备配对')} · ${escape(BloraStepUp.formatRemaining((Number(new Date(connector.rotationExpiresAt).getTime()) || 0) - Date.now()))}</small>`
            : '';
          const id = escape(connector.id);
          const seen = connector.lastSeenAt && new Date(connector.lastSeenAt).toLocaleString();
          const info = [connector.version, !connector.online && seen && `${t('上次连接')} ${seen}`, connector.tokenPrefix].filter(Boolean).join(' · ');
          const isCloudSandbox = Boolean(connector.isCloudSandbox || connector.source === 'cloud-worker');
          return `<article class="ba-connector-card" data-connector-id="${id}" data-current="${current(connector)}">
            <div><strong>${escape(connector.name)}</strong>
              <span class="ba-connector-online" data-online="${!!connector.online}">${connector.online ? t('在线') : t('离线')}</span>
              <small>${escape(info)}</small>${rotation}</div>
            <div class="ba-connector-card__actions">
              ${current(connector) ? `<span class="blora-tag">${t('当前设备')}</span>` : connector.online ? `<button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-use-device="${id}" ${this.streaming ? 'disabled' : ''}>${t('切换到此设备')}</button>` : ''}
              ${isCloudSandbox
                ? `<span class="blora-tag">${t('云端沙箱 · 不可移除')}</span>`
                : `<button type="button" class="blora-button" data-variant="danger" data-size="sm" data-revoke="${id}">${t('移除')}</button>
                  <details><summary>${t('管理')}</summary>
                    <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-rotate="${id}">${t('轮换')}</button>
                    <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-rename="${id}">${t('重命名设备')}</button>
                  </details>`}
            </div></article>`;
        }).join(''));
      };

      const refreshSudo = async () => {
        try {
          sudoInfo = await BloraStepUp.getMethods(scope);
        } catch (_) {
          sudoInfo = { active: false, methods: [] };
        }
        if (closed) return { active: false };
        const state = sudoInfo.sudo?.active ? sudoInfo.sudo : { active: false };
        const stateHost = element.querySelector('[data-sudo-state]');
        const hint = element.querySelector('[data-pairing-hint]');
        const exit = element.querySelector('[data-sudo-exit]');
        if (sudoTimer) { clearInterval(sudoTimer); sudoTimer = null; }
        if (state.active) {
          stateHost.dataset.active = 'true';
          stateHost.textContent = `${t('sudo 已开启，剩余')} ${BloraStepUp.formatRemaining(state.expiresAt - Date.now())}`;
          exit.hidden = false;
          hint.textContent = t('当前处于 sudo 模式，生成配对码、轮换或撤销无需再次验证。');
          sudoTimer = setInterval(() => {
            const remaining = Number(state.expiresAt) - Date.now();
            if (remaining <= 0) {
              if (sudoTimer) clearInterval(sudoTimer);
              sudoTimer = null;
              refreshSudo();
              return;
            }
            stateHost.textContent = `${t('sudo 已开启，剩余')} ${BloraStepUp.formatRemaining(remaining)}`;
          }, 1000);
        } else {
          stateHost.dataset.active = 'false';
          stateHost.textContent = '';
          exit.hidden = true;
          hint.textContent = (sudoInfo.methods && sudoInfo.methods.length)
            ? t('生成配对码前需要完成一次二次验证。')
            : t('请先在安全设置中启用双重认证或注册通行密钥。');
        }
        return state;
      };

      const ensureSudo = async () => {
        try {
          await BloraStepUp.ensureSudo(scope);
          await refreshSudo();
          return true;
        } catch (error) {
          if (error?.code !== 'step_up_cancelled') feedback.textContent = error.message || t('二次验证失败');
          return false;
        }
      };

      const postWithSudo = async (url, body, method = 'POST') => {
        const sendWithHeaders = async () => fetch(url, {
          method, credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(body || {}),
        });
        let response = await sendWithHeaders();
        let data = await response.json().catch(() => ({}));
        if (BloraStepUp.isStepUpRequired(response, data)) {
          if (!(await ensureSudo())) return null;
          response = await sendWithHeaders();
          data = await response.json().catch(() => ({}));
        }
        if (!response.ok) throw new Error(data.error || t('操作失败'));
        return data;
      };

      const commandFor = (data, name) => {
        const origin = /^http:\/\/localhost(?::\d+)?$/.test(location.origin)
          ? location.origin.replace('localhost', '127.0.0.1')
          : location.origin;
        return `blora-connector pair --server ${origin} --code ${data.code} --name ${name}`;
      };

      const pollingStatus = async (pairingId, statusHost, expiresAt) => {
        if (closed) return;
        try {
          const response = await fetch(`/api/connectors/pairings/${encodeURIComponent(pairingId)}`, { credentials: 'same-origin' });
          const data = response.ok ? await response.json() : {};
          if (closed) return;
          if (data.status === 'paired') {
            if (statusTimer) clearInterval(statusTimer);
            if (resultTimer) clearInterval(resultTimer);
            statusTimer = null;
            resultTimer = null;
            setHTML(statusHost, `<span class="ba-pairing-status" data-tone="success">${t('配对完成')}${data.connector?.name ? ` · ${escape(data.connector.name)}` : ''}</span>`);
            await this.loadConnectors();
            render();
          } else if (data.status === 'expired' || Date.now() >= expiresAt) {
            if (statusTimer) clearInterval(statusTimer);
            if (resultTimer) clearInterval(resultTimer);
            statusTimer = null;
            resultTimer = null;
            statusHost.textContent = t('配对码已过期');
          }
        } catch (_) {}
      };

      const showPairing = (data, name) => {
        showForm(true);
        pairing.scrollIntoView({ block: 'nearest' });
        if (resultTimer) clearInterval(resultTimer);
        if (statusTimer) clearInterval(statusTimer);
        resultTimer = null;
        statusTimer = null;
        const expiresAt = Number(new Date(data.expiresAt).getTime()) || (Date.now() + 10 * 60_000);
        setHTML(resultHost(), `<div class="ba-pairing-result">
          <div class="ba-pairing-result__head"><code>${escape(data.code)}</code><span data-pairing-countdown>${escape(BloraStepUp.formatRemaining(expiresAt - Date.now()))}</span></div>
          <p>${t('10 分钟内有效。连接器 token 不会写入浏览器存储。')}</p>
          <pre><code>${escape(commandFor(data, name))}</code></pre>
          <p class="ba-pairing-status" data-pairing-status>${t('等待本机配对…')}</p>
        </div>`);
        const statusHost = resultHost().querySelector('[data-pairing-status]');
        const countdown = resultHost().querySelector('[data-pairing-countdown]');
        resultTimer = setInterval(() => {
          const remaining = expiresAt - Date.now();
          if (countdown) countdown.textContent = BloraStepUp.formatRemaining(Math.max(0, remaining));
          if (remaining <= 0 && resultTimer) { clearInterval(resultTimer); resultTimer = null; }
        }, 1000);
        if (data.pairingId) {
          statusTimer = setInterval(() => pollingStatus(data.pairingId, statusHost, expiresAt), 4000);
          pollingStatus(data.pairingId, statusHost, expiresAt);
        }
      };

      const refresh = element.querySelector('[data-refresh-devices]');
      const reload = async () => {
        refresh.disabled = true;
        feedback.textContent = '';
        try {
          if (!await this.loadConnectors(true)) feedback.textContent = t('刷新失败，请重试');
          if (!closed) render();
        } finally { refresh.disabled = false; }
      };
      refresh.onclick = reload;
      render();

      element.querySelector('[data-generate-pairing]')?.addEventListener('click', async () => {
        const status = resultHost();
        const name = element.querySelector('#baConnectorName')?.value.trim() || '';
        if (!name) { setHTML(status, `<span data-tone="danger">${t('请输入设备名称')}</span>`); return; }
        status.textContent = t('正在生成...');
        try {
          if (!(await ensureSudo())) { status.textContent = ''; return; }
          status.textContent = t('正在生成...');
          const data = await postWithSudo('/api/connectors/pairing', { name });
          if (!data) { status.textContent = ''; return; }
          showPairing(data, data.name || name);
        } catch (error) { setHTML(status, `<span data-tone="danger">${escape(error.message)}</span>`); }
      });

      element.querySelector('[data-sudo-exit]')?.addEventListener('click', async () => {
        try {
          await fetch('/api/security/sudo', {
            method: 'DELETE', credentials: 'same-origin',
            headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          });
        } catch (_) {}
        await refreshSudo();
      });

      const openRenameDialog = connector => {
        const modal = Dialog.showModal({
          title: t('重命名设备'),
          width: 420,
          content: `<div class="ba-connector-rename">
            <div class="form-group">
              <label for="baRenameDeviceInput">${t('设备名称')}</label>
              <input id="baRenameDeviceInput" class="blora-input input" maxlength="100" autocomplete="off" value="${escape(connector.name || '')}">
            </div>
            <div class="ba-step-up__error" data-rename-error hidden></div>
          </div>`,
          footer: `<button type="button" class="blora-button" data-variant="outline" data-rename-device-cancel>${t('取消')}</button><button type="button" class="blora-button" data-variant="primary" data-rename-device-save>${t('保存')}</button>`,
        });
        const input = modal.element.querySelector('#baRenameDeviceInput');
        const errorHost = modal.element.querySelector('[data-rename-error]');
        const saveButton = modal.element.querySelector('[data-rename-device-save]');
        const showError = message => {
          if (!errorHost) return;
          errorHost.textContent = message || '';
          errorHost.hidden = !message;
        };
        input?.focus();
        input?.select();
        modal.element.querySelector('[data-rename-device-cancel]')?.addEventListener('click', () => modal.close(false));
        const submit = async () => {
          const name = (input?.value || '').trim();
          if (!name) { showError(t('请输入设备名称')); input?.focus(); return; }
          if (name === connector.name) { modal.close(false); return; }
          if (saveButton) saveButton.disabled = true;
          showError('');
          try {
            const data = await postWithSudo(`/api/connectors/${encodeURIComponent(connector.id)}`, { name }, 'PATCH');
            if (!data) return;
            modal.close(true);
            await this.loadConnectors();
            if (!closed) render();
            window.app?.showToast?.(t('设备名称已更新'), 'success');
          } catch (error) {
            showError(error.message || t('重命名失败'));
          } finally {
            if (saveButton) saveButton.disabled = false;
          }
        };
        modal.element.querySelector('[data-rename-device-save]')?.addEventListener('click', submit);
        input?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } });
      };

      list.addEventListener('click', async (event) => {
        const use = event.target.closest('[data-use-device]');
        if (use) {
          if (this.streaming || !this.connectorById(use.dataset.useDevice)?.online) return;
          element.close('switch');
          await this.selectRunLocation(`local:${use.dataset.useDevice}`);
          return;
        }
        const revoke = event.target.closest('[data-revoke]');
        const rotate = event.target.closest('[data-rotate]');
        const rename = event.target.closest('[data-rename]');
        if (!revoke && !rotate && !rename) return;
        const target = revoke || rotate || rename;
        const id = target.dataset.revoke || target.dataset.rotate || target.dataset.rename;
        const connector = this.connectorById(id);
        if (!connector || connector.isCloudSandbox || connector.source === 'cloud-worker') return;
        if (rename) {
          openRenameDialog(connector);
          return;
        }
        if (revoke && !await Dialog.confirm(t('移除设备'), `${escape(connector.name)}：${t('连接将断开，再次使用需要重新配对。')}`, { danger: true, confirmText: t('移除') })) return;
        if (closed || !(await ensureSudo())) return;
        try {
          if (revoke) {
            await postWithSudo(`/api/connectors/${encodeURIComponent(id)}/revoke`, {});
            await this.loadConnectors();
            if (this.runLocation === 'local' && this.connectorId === id) {
              await this.selectRunLocation('cloud');
            }
            render();
            return;
          }
          const data = await postWithSudo(`/api/connectors/${encodeURIComponent(id)}/rotate`, { name: connector?.name });
          if (!data) return;
          await this.loadConnectors();
          render();
          showPairing(data, data.name || connector?.name || defaultName);
        } catch (error) { feedback.textContent = error.message; }
      });
      await Promise.all([reload(), refreshSudo()]);
      if (!closed && add.getAttribute('aria-expanded') === 'false' && !this.connectors.some(c => c.status === 'active')) showForm(true);
    },

    async loadHistory() {
      const list = document.getElementById('baHistoryList');
      if (!list) return;
      if (!list.querySelector('.chat-row')) {
        setHTML(list, Array.from({ length: 4 }, () => `<div class="ba-history__skeleton" aria-hidden="true"><blora-skeleton class="ba-history__skeleton-avatar" shape="circle"></blora-skeleton><blora-skeleton style="height:14px;width:68%"></blora-skeleton><blora-skeleton style="height:12px;width:90%"></blora-skeleton></div>`).join(''));
      }
      try {
        if (this.mode === 'chat' && this.runLocation === 'cloud') {
          const response = await fetch('/api/conversations', { credentials: 'same-origin' });
          const data = response.ok ? await response.json() : [];
          this.conversations = Array.isArray(data) ? data : [];
          this.renderHistory(this.conversations, item => item.title || t('新对话'), item => item.preview || item.model || '');
        } else if (this.mode === 'chat' && this.runLocation === 'local') {
          // Show every session on the local daemon, not only threads created
          // through CR. Unbound daemon sessions are bound on first click.
          // Bound threads come from CR's database, so render them even when
          // the daemon session list is slow or temporarily unavailable.
          const threadsResponse = await fetchWithTimeout('/api/connectors/threads', { credentials: 'same-origin' }, 12000);
          const threadData = threadsResponse.ok ? await threadsResponse.json() : [];
          const allThreads = Array.isArray(threadData) ? threadData : [];
          const bound = allThreads.filter(thread => thread.connectorId === this.connectorId);
          const localTitle = item => item.title || t('本机会话');
          const localMeta = item => (item.unbound ? t('未绑定 · 本机') : (this.connectorById(item.connectorId)?.name || t('本机')));
          if (bound.length) {
            // Render CR-bound threads immediately; the daemon list is enrichment.
            this.threads = bound;
            this.renderHistory(bound, localTitle, localMeta);
          }
          const boundSessions = new Set(bound.map(thread => thread.daemonSessionId));
          let unbound = [];
          let sessionRows = [];
          if (this.connectorId) {
            try {
              const sessionsResponse = await fetchWithTimeout(
                `/api/connectors/${encodeURIComponent(this.connectorId)}/sessions`,
                { credentials: 'same-origin' }, 8000);
              if (sessionsResponse.ok) {
                const data = await sessionsResponse.json().catch(() => ({}));
                sessionRows = Array.isArray(data.sessions) ? data.sessions : [];
                unbound = sessionRows
                  .filter(session => session?.sessionId && !boundSessions.has(session.sessionId))
                  // 旧版 daemon 仍会把 [recap] 复核子会话列进来，这里按标题前缀兜底隐藏。
                  .filter(session => !/^\[recap/.test(String(session.title || '')))
                  .slice(0, 100)
                  .map(session => ({ ...session, unbound: true }));
              }
            } catch (_) { /* 连接器会话列表失败时仍展示已绑定的本机会话 */ }
          }
          const sessionStatus = new Map(sessionRows.map(session => [session.sessionId, session]));
          const boundWithStatus = bound.map(thread => {
            const remote = sessionStatus.get(thread.daemonSessionId);
            if (!remote) return thread;
            return {
              ...thread,
              running: Boolean(thread.running || remote.status === 'running' || remote.run_status === 'running' || remote.runStatus === 'running'),
            };
          });
          this.threads = [...boundWithStatus, ...unbound];
          this.renderHistory(this.threads, localTitle, localMeta);
        } else if (this.mode === 'imagine') {
          const response = await fetch('/api/agent/images', { credentials: 'same-origin' });
          if (response.status === 404) return this.showUnavailable();
          const imageData = response.ok ? await response.json() : [];
          this.images = Array.isArray(imageData) ? imageData : [];
          this.renderHistory(this.images, item => (item.prompt || t('图片')).slice(0, 42), item => item.model_id || '');
        } else {
          const response = await fetch('/api/agent/manage/threads', { credentials: 'same-origin' });
          if (response.status === 403) return this.showUnavailable();
          if (response.status === 404) return this.showUnavailable();
          const threadData = response.ok ? await response.json() : [];
          this.threads = Array.isArray(threadData) ? threadData : [];
          this.renderHistory(this.threads, item => item.title || t('新对话'), item => item.model_id || '');
        }
      } catch (_) {
        setHTML(list, `<blora-empty title="${t('历史加载失败')}" description="${t('请稍后重试。')}"></blora-empty>`);
      }
    },

    renderHistory(items, titleOf, metaOf) {
      const historyItems = Array.isArray(items) ? items : [];
      this._disconnectHistoryLoadMore();
      this._lastHistoryArgs = { items: historyItems, titleOf, metaOf };
      const active = historyItems.find(item => !item.unbound && Number(item.id) === Number(this.activeId));
      document.getElementById('baChatName').textContent = active ? titleOf(active) : this.mode === 'chat' ? 'Blora Agent' : this.mode;
      const now = new Date();
      const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
      const timeFormat = this._historyTimeFormat ||= new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', hour12: false });
      const dateFormat = this._historyDateFormat ||= new Intl.DateTimeFormat([], { month: 'numeric', day: 'numeric' });
      const timeCache = this._historyTimeCache ||= new Map();
      const timeOf = item => {
        const raw = item.updated_at || item.updatedAt || item.created_at || '';
        const cacheKey = `${todayKey}|${raw}`;
        const cached = timeCache.get(cacheKey);
        if (cached !== undefined) return cached;
        const date = new Date(raw);
        if (!Number.isFinite(date.getTime())) return '';
        const sameDay = date.getFullYear() === now.getFullYear()
          && date.getMonth() === now.getMonth()
          && date.getDate() === now.getDate();
        const text = sameDay ? timeFormat.format(date) : dateFormat.format(date);
        if (timeCache.size >= 256) timeCache.delete(timeCache.keys().next().value);
        timeCache.set(cacheKey, text);
        return text;
      };
      const searchEl = document.getElementById('baHistorySearch');
      if (searchEl && !searchEl.dataset.baBound) {
        searchEl.dataset.baBound = '1';
        const refilter = () => {
          if (this._lastHistoryArgs) {
            const a = this._lastHistoryArgs;
            this.renderHistory(a.items, a.titleOf, a.metaOf);
          }
        };
        searchEl.addEventListener('input', refilter);
        searchEl.addEventListener('change', refilter);
        searchEl.addEventListener('click', (e) => {
          if (e.target.closest('.blora-search__clear')) setTimeout(refilter, 0);
        });
      }
      const kw = (searchEl?.value || '').trim().toLowerCase();
      const filtered = kw
        ? historyItems.filter(item => `${titleOf(item)} ${metaOf(item)}`.toLowerCase().includes(kw))
        : historyItems;

      const list = document.getElementById('baHistoryList');
      if (!filtered.length) {
        const description = kw
          ? t('没有匹配的对话记录。')
          : (this.mode === 'imagine'
            ? t('管理员可以在 Manage 里把模型标成图像。')
            : t('发送后会保存在这里。'));
        setHTML(list, `<blora-empty title="${Dom.escapeHtml(kw ? t('无匹配结果') : (this.mode === 'imagine' ? t('还没有图片') : t('还没有对话')))}" description="${Dom.escapeHtml(description)}"></blora-empty>`);
        return;
      }
      const itemHtml = item => {
        const isActive = !item.unbound && Number(item.id) === Number(this.activeId);
        const isRunning = Boolean(
          item.running
          || item.status === 'running'
          || item.run_status === 'running'
          || item.runStatus === 'running'
          || item.latestRun?.status === 'running'
          || (this.streaming && isActive)
        );
        return `
        <button type="button" data-initial="${Dom.escapeHtml(Array.from(titleOf(item).trim())[0] || 'B')}" class="chat-row ba-history__item${isActive ? ' is-active' : ''}"${isRunning ? ' data-status="running"' : ''} data-id="${item.unbound ? '' : Number(item.id)}" data-session="${item.unbound ? Dom.escapeHtml(item.sessionId) : ''}">
          <strong>${Dom.escapeHtml(titleOf(item))}</strong><time>${Dom.escapeHtml(timeOf(item))}</time>
          <small>${Dom.escapeHtml(item.preview || metaOf(item))}</small>
        </button>
      `;
      };
      const chunkSize = watchLayout ? WATCH_LIST_PAGE_SIZE : 120;
      const initial = filtered.slice(0, chunkSize);
      setHTML(list, initial.map(itemHtml).join(''));
      if (filtered.length > initial.length) {
        this._mountHistoryLoadMore(list, filtered, initial.length, chunkSize, itemHtml);
      }
      if (!list._baHistoryClickBound) {
        list._baHistoryClickBound = true;
        list.addEventListener('click', (event) => {
          const button = event.target.closest('button[data-id]');
          if (!button) return;
          this.toggleHistory(false);
          const sessionId = button.dataset.session;
          if (sessionId) { this.bindLocalSession(sessionId); return; }
          const id = Number(button.dataset.id);
          if (this.mode === 'chat' && this.runLocation === 'cloud') this.loadConversation(id);
          else if (this.mode === 'chat' && this.runLocation === 'local') this.loadLocalThread(id);
          else if (this.mode === 'imagine') this.showImage(id);
          else this.loadThread(id);
        });
      }
    },

    _disconnectHistoryLoadMore() {
      this._historyLoadMoreObserver?.disconnect?.();
      this._historyLoadMoreObserver = null;
      if (this._historyLoadMoreScroll) {
        this._historyLoadMoreRoot?.removeEventListener('scroll', this._historyLoadMoreScroll);
        this._historyLoadMoreScroll = null;
      }
      this._historyLoadMoreRoot = null;
      this._historyLoadMoreEl?.remove?.();
      this._historyLoadMoreEl = null;
    },

    _mountHistoryLoadMore(list, items, start, chunkSize, itemHtml) {
      const root = list;
      if (!root) return;
      this._historyLoadMoreRoot = root;
      const marker = document.createElement('div');
      marker.className = 'ba-history__load-more';
      marker.setAttribute('aria-hidden', 'true');
      list.appendChild(marker);
      this._historyLoadMoreEl = marker;
      let index = start;
      let loading = false;
      const appendNext = () => {
        if (loading || marker !== this._historyLoadMoreEl || !marker.isConnected) return;
        loading = true;
        const next = items.slice(index, index + chunkSize);
        index += next.length;
        marker.remove();
        if (next.length) {
          if (watchLayout) {
            setHTML(list, next.map(itemHtml).join(''));
            list.scrollTop = 0;
          } else {
            list.insertAdjacentHTML('beforeend', next.map(itemHtml).join(''));
          }
        }
        if (index < items.length) {
          list.appendChild(marker);
          if (this._historyLoadMoreObserver) {
            this._historyLoadMoreObserver.unobserve(marker);
            this._historyLoadMoreObserver.observe(marker);
          }
        } else {
          this._disconnectHistoryLoadMore();
        }
        loading = false;
      };
      if (typeof IntersectionObserver === 'function') {
        this._historyLoadMoreObserver = new IntersectionObserver(entries => {
          if (entries.some(entry => entry.isIntersecting && entry.target === marker)) appendNext();
        }, { root, rootMargin: '240px 0px' });
        this._historyLoadMoreObserver.observe(marker);
      } else {
        const onScroll = () => {
          if (root.scrollTop + root.clientHeight >= root.scrollHeight - 240) appendNext();
        };
        this._historyLoadMoreScroll = onScroll;
        root.addEventListener('scroll', onScroll, { passive: true });
      }
    },

    async bindLocalSession(sessionId) {
      const connector = this.connectorById(this.connectorId);
      if (!connector) return;
      this.setLoading(true, t('正在连接会话…'));
      try {
        const response = await fetch(`/api/connectors/${encodeURIComponent(connector.id)}/sessions/bind`, {
          method: 'POST', credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ sessionId }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.id) throw new Error(data.error || t('绑定本机会话失败'));
        await this.loadLocalThread(data.id);
      } catch (error) {
        this.appendError(error.message || t('绑定本机会话失败'));
      } finally {
        this.setLoading(false);
      }
    },

    async loadConversation(id) {
      this.abort?.abort();
      this.stopLocalEvents();
      this.setStreaming(false);
      this.setLoading(true, t('正在加载对话…'));
      try {
        const response = await fetch(`/api/conversations/${id}`, { credentials: 'same-origin' });
        if (!response.ok) return;
        const data = await response.json();
        await this.fadeThreadOut();
        this.activeId = data.id;
        this.messages = Array.isArray(data.messages) ? data.messages.map(message => {
          const meta = message?.meta && typeof message.meta === 'object' ? message.meta : null;
          return {
            ...message,
            ...(meta && Array.isArray(meta.attachments) ? { attachments: normalizeAttachmentList(meta.attachments) } : {}),
          };
        }) : [];
        this._resetThreadWindow();
        if (data.model) {
          this.setModel(data.model);
        }
        const system = document.getElementById('baSystem');
        if (system && data.system_prompt) system.value = data.system_prompt;
        this.renderThread();
        this.fadeThreadIn();
        this.loadHistory();
      } finally {
        this.setLoading(false);
      }
    },

    showImage(id) {
      const image = this.images.find(item => Number(item.id) === Number(id));
      if (!image) return;
      this.activeId = image.id;
      this._resetThreadWindow();
      const thread = document.getElementById('baThread');
      thread?.classList.toggle('ba-thread--watch', watchLayout);
      const imagePrompt = watchLayout && watchMarkdownNeedsPreview(image.prompt || '')
        ? `<div class="ba-watch-text">${Dom.escapeHtml(watchTextPreview(image.prompt || '').preview)}</div>`
        : this.renderRich(image.prompt || '');
      setHTML(thread, `
        <img class="ba-image" alt="" src="${Dom.escapeHtml(image.url)}">
        <div class="ba-bubble ba-bubble--user">${imagePrompt}</div>
      `);
      this.fadeThreadIn();
      this.loadHistory();
    },

    async loadThread(id) {
      this.abort?.abort();
      this.stopLocalEvents();
      this.setStreaming(false);
      this.setLoading(true, t('正在加载对话…'));
      try {
        const response = await fetch(`/api/agent/manage/threads/${id}`, { credentials: 'same-origin' });
        if (response.status === 404) return this.showUnavailable();
        if (!response.ok) return;
        const data = await response.json();
        await this.fadeThreadOut();
        this.activeId = data.id;
        this.messages = Array.isArray(data.messages) ? data.messages : [];
        this._resetThreadWindow();
        this.pendingApproval = data.approval && data.approval.status === 'pending' ? {
          approval_id: data.approval.id,
          id: data.approval.tool_call_id,
          name: data.approval.tool_name,
          arguments: data.approval.arguments || {},
          preview: data.approval.preview || null
        } : null;
        this.threadAttachments = Array.isArray(data.attachments) ? data.attachments : [];
        this.draftAttachments = [];
        this.renderAttachments();
        if (data.model_id) {
          this.setModel(data.model_id);
        }
        this.renderThread();
        this.fadeThreadIn();
        this.loadHistory();
      } finally {
        this.setLoading(false);
      }
    },

    async loadLocalThread(id) {
      const version = ++this.localContextVersion;
      this.stopLocalEvents();
      // Switching threads must never inherit the previous thread's running
      // indicator, pending cards or streaming state.
      this.setStreaming(false);
      this.localSession = null;
      this.localThreadId = null;
      this.localStopped = false;
      this.localInterrupted = null;
      this.localReviewReady = false;
      this.localApprovals = [];
      this.localInputs = [];
      this.localRecap = null;
      this.localPlan = null;
      this.currentRequestId = null;
      this.currentRunId = null;
      this.crRunRequestId = null;
      this.pendingUserEchoes = [];
      this.localSequence = 0;
      this.localAssistant = '';
      this.localReasoning = '';
      this.syncRightPanel();
      this.setLoading(true, t('正在加载会话…'));
      try {
        const response = await fetchWithTimeout(`/api/connectors/threads/${id}`, { credentials: 'same-origin' }, 20000);
        if (version !== this.localContextVersion) return;
        if (!response.ok) {
          const failure = await response.json().catch(() => ({}));
          this.appendError(failure.error || t('本机会话加载失败'));
          return;
        }
        const data = await response.json();
        if (version !== this.localContextVersion) return;
        if (data.connectorId !== this.connectorId) return this.appendError(t('该会话属于另一台电脑'));
        await this.fadeThreadOut();
        if (version !== this.localContextVersion) return;
        this.activeId = data.id;
        this.localThreadId = data.id;
        this.localSession = { threadId: data.id, daemonSessionId: data.daemonSessionId, workspaceId: data.workspaceId };
        this._pendingRefresh = null;
        this.messages = Array.isArray(data.messages) ? data.messages.map(row => ({
          ...row,
          attachments: normalizeAttachmentList(row.attachments),
        })) : [];
        this._resetThreadWindow();
        if (data.modelId) this.setModel(data.modelId);
        this.syncPermissionSelect(data.permissionMode || 'auto');
        this.localAssistant = '';
        this.localReasoning = '';
        this.localApprovals = [];
        this.localInputs = [];
        this.localRecap = null;
        this.localPlan = data.plan || null;
        this.recapOverride = null;
        try {
          const saved = localStorage.getItem(`baRecap:${this.connectorId}:${this.localThreadId}`);
          if (saved !== null) this.recapOverride = saved === 'true';
        } catch (_) {}
        this.pendingUserEchoes = [];
        const latestRun = data.latestRun;
        this.currentRequestId = latestRun?.request_id || null;
        this.currentRunId = latestRun?.run_id || null;
        this.crRunRequestId = latestRun?.status === 'running' ? (latestRun.request_id || null) : null;
        this.localSequence = Number(data.connectorSequence || 0);
        this.localInterrupted = latestRun?.status === 'interrupted' ? latestRun.request_id : null;
        this.localReviewReady = latestRun?.status === 'interrupted' && !!latestRun.reviewed_at;
        this.localStopped = latestRun?.status === 'running';
        if (data.agentMode) this.agentMode = data.agentMode;
        if (data.workspaceId) this.selectedWorkspaceId = data.workspaceId;
        this.renderAgentMode();
        this.renderWorkspaceSelection();
        this.renderThread();
        this.fadeThreadIn();
        this.renderConnectorStatus();
        const connector = this.connectorById(this.connectorId);
        if (connector?.online) {
          // Keep a session-level stream open even without a CR-owned run so a
          // TUI run on the same session appears here in real time.
          const runningRequestId = latestRun?.status === 'running' ? latestRun.request_id : null;
          if (runningRequestId) this.setStreaming(true);
          this.connectLocalEvents(this.localThreadId, runningRequestId || null).catch(() => {});
          // Pending questions/approvals also exist for TUI-origin runs, which
          // have no CR ledger row. Always reconcile from the connector instead
          // of only when `latestRun` is a running CR request.
          await this.refreshLocalPending();
        }
        this.loadHistory();
      } catch (error) {
        if (version === this.localContextVersion) this.appendError(error.message || t('本机会话加载失败'));
      } finally {
        if (version === this.localContextVersion) this.setLoading(false);
      }
    },

    async startNew() {
      await this.fadeThreadOut();
      this.stopLocalEvents();
      this.activeId = null;
      this.messages = [];
      this.pendingApproval = null;
      this.draftAttachments = [];
      this.threadAttachments = [];
      this.localContextVersion++;
      this.localThreadId = null;
      this.localSession = null;
      this._pendingRefresh = null;
      this.localRequestId = null;
      this.localAssistant = '';
      this.localReasoning = '';
      this.localApprovals = [];
      this.localInputs = [];
      this.localRecap = null;
      this.localPlan = null;
      this.recapOverride = null;
      this.pendingUserEchoes = [];
      this.syncPermissionSelect('auto');
      this.localInterrupted = null;
      this.localReviewReady = false;
      this.localStopped = false;
      this.localSequence = 0;
      this.renderConnectorStatus();
      this.renderAttachments();
      this.setStreaming(false);
      this.syncComposerState();
      this._resetThreadWindow();
      this.renderThread();
      this.loadHistory();
    },

    _resetThreadWindow() {
      const thread = document.getElementById('baThread');
      if (thread) thread._baThreadWindow = null;
      this._invalidateMessageRenderCache();
      this._watchExpandedRows?.clear?.();
      this._watchTailAnchor = null;
    },

    _rowsForThreadWindow(thread, blocks) {
      const state = thread?._baThreadWindow;
      if (!state || state.blocks !== blocks || !state.cache) return null;
      state.limitRows = watchLayout ? 24 : 80;
      state.limitNodes = watchLayout ? WATCH_THREAD_DOM_BUDGET : 1800;
      const cache = state.cache;
      const rowBudget = Math.max(24, Number(state.limitRows) || 24);
      const nodeBudget = Math.max(40, (Number(state.limitNodes) || WATCH_THREAD_DOM_BUDGET) - 2);
      const rowAt = (index) => {
        const block = blocks[index];
        const version = Number(block?._version) || 0;
        const key = this.blockKey(block);
        const cached = cache.blockRows.get(index);
        if (cached && cached.version === version && cached.key === key) return cached;
        const rows = this.messageRowsForBlock(block);
        const nodes = rows.reduce((sum, row) => sum + watchNodeCount(row[1]), 0);
        const next = { rows, nodes, count: cache.counts[index], version, key };
        cache.blockRows.set(index, next);
        return next;
      };
      const range = (from, to) => {
        const rows = [];
        let visible = 0;
        let nodes = 0;
        for (let i = from; i < to; i += 1) {
          const block = rowAt(i);
          rows.push(...block.rows);
          visible += block.count;
          nodes += block.nodes;
        }
        return { start: from, end: to, rows, visible, nodes };
      };
      const tail = (end) => {
        let start = end;
        let visible = 0;
        let nodes = 0;
        while (start > 0) {
          const block = rowAt(start - 1);
          if (start < end && (visible + block.count > rowBudget || nodes + block.nodes > nodeBudget)) break;
          start -= 1;
          visible += block.count;
          nodes += block.nodes;
          if (visible >= rowBudget || nodes >= nodeBudget) break;
        }
        return range(start, end);
      };
      let next;
      const previousFollow = followStateFor(thread).follow;
      if (state.forceTail) {
        next = tail(blocks.length);
        state.forceTail = false;
      } else if (previousFollow || state.start == null) {
        next = tail(blocks.length);
      } else {
        const start = state.startKey != null && cache.blockIndex.has(state.startKey)
          ? cache.blockIndex.get(state.startKey)
          : Math.max(0, Math.min(Number(state.start) || 0, blocks.length));
        const end = state.end != null
          ? Math.max(start, Math.min(Number(state.end) || 0, blocks.length))
          : blocks.length;
        next = end < blocks.length ? range(start, end) : tail(blocks.length);
      }
      if (!next.rows.length) next = tail(blocks.length);
      state.start = next.start;
      state.end = next.end;
      state.windowRows = next.visible;
      state.windowNodes = next.nodes;
      state.startKey = blocks[state.start] ? this.blockKey(blocks[state.start]) : null;
      state.endKey = blocks[state.end] ? this.blockKey(blocks[state.end]) : null;
      let hiddenOlder = 0;
      for (let i = 0; i < next.start; i += 1) hiddenOlder += cache.counts[i];
      let hiddenNewer = 0;
      for (let i = next.end; i < cache.counts.length; i += 1) hiddenNewer += cache.counts[i];
      return {
        start: state.start,
        end: state.end,
        excludedRows: cache.totalRows - state.windowRows,
        hiddenOlder,
        hiddenNewer,
        windowRows: state.windowRows,
        windowNodes: state.windowNodes,
        rows: next.rows,
        previousFollow,
        hasOlder: hiddenOlder > 0,
        hasNewer: hiddenNewer > 0,
      };
    },

    fadeThreadIn() {
      const thread = document.getElementById('baThread');
      if (!thread || !motion()) return;
      thread.classList.remove('ba-thread--enter');
      void thread.offsetWidth;
      thread.classList.add('ba-thread--enter');
    },

    fadeThreadOut() {
      const thread = document.getElementById('baThread');
      if (!thread || !thread.children.length) return Promise.resolve();
      thread.classList.remove('cr-fade-in', 'ba-thread--enter');
      thread.classList.add('cr-fade-out');
      return new Promise(resolve => setTimeout(() => {
        thread.replaceChildren();
        thread.classList.remove('cr-fade-out');
        resolve();
      }, 120));
    },

    setFadeText(element, text) {
      if (!element || element.textContent === text) return;
      if (element._crFadeTimer) clearTimeout(element._crFadeTimer);
      element.classList.remove('cr-fade-in');
      element.classList.add('cr-fade-out');
      element._crFadeTimer = setTimeout(() => {
        element._crFadeTimer = null;
        element.textContent = text;
        element.classList.remove('cr-fade-out');
        element.classList.add('cr-fade-in');
      }, 110);
    },

    fadeInElement(element) {
      if (!element || !element.classList) return;
      element.classList.remove('cr-fade-in');
      void element.offsetWidth;
      element.classList.add('cr-fade-in');
    },

    async fadeRemove(element) {
      if (!element) return;
      element.classList.add('cr-fade-out');
      await new Promise(resolve => setTimeout(resolve, 120));
      element.remove();
    },

    renderLocalPlan() {
      const host = document.getElementById('baPlan');
      if (!host) return;
      const plan = this.mode === 'chat' && this.runLocation === 'local' && this.localThreadId ? this.localPlan : null;
      const steps = Array.isArray(plan?.steps)
        ? plan.steps.filter(step => step && typeof step === 'object')
        : [];
      if (!steps.length) {
        this._planSignature = '';
        if (!host.hidden) {
          host.hidden = true;
          host.replaceChildren();
        }
        return;
      }
      const allowed = new Set(['pending', 'in_progress', 'done']);
      const marks = { pending: '○', in_progress: '◐', done: '✓' };
      const signature = JSON.stringify({ steps, note: plan.note || null });
      if (signature === this._planSignature) {
        host.hidden = false;
        return;
      }
      this._planSignature = signature;
      const done = steps.filter(step => step.status === 'done').length;
      const currentStep = steps.find(step => step.status === 'in_progress')
        || steps.find(step => step.status === 'pending')
        || steps[steps.length - 1];
      const collapsedLabel = currentStep?.title
        ? `${t('正在推进任务')} ${done}/${steps.length} : ${currentStep.title}`
        : `${t('正在推进任务')} ${done}/${steps.length}`;
      const collapsed = this._planCollapsed === true;
      host.hidden = false;
      host.dataset.collapsed = String(collapsed);
      setHTML(host, `<div class="ba-plan__details">`
        + `<button type="button" class="ba-plan__head" aria-expanded="${String(!collapsed)}">`
        + `<span data-fluent-icon="clipboard-task-list-ltr-20-regular" data-fluent-size="16" aria-hidden="true"></span>`
        + `<strong class="ba-plan__title-expanded">${t('任务清单')}</strong>`
        + `<strong class="ba-plan__title-collapsed">${Dom.escapeHtml(collapsedLabel)}</strong>`
        + `<span class="ba-plan__progress">${done} / ${steps.length}</span>`
        + `<span class="ba-plan__chevron" data-fluent-icon="chevron-down-16-regular" data-fluent-size="16" aria-hidden="true"></span>`
        + `</button>`
        + `<div class="ba-plan__collapse"><div class="ba-plan__body"><ol class="ba-plan__steps">${steps.map(step => {
          const status = allowed.has(step.status) ? step.status : 'pending';
          return `<li class="ba-plan__step" data-status="${status}"><span class="ba-plan__mark" aria-hidden="true">${marks[status]}</span><span class="ba-plan__title">${Dom.escapeHtml(String(step.title || ''))}</span></li>`;
        }).join('')}</ol>`
        + (plan.note ? `<p class="ba-plan__note">${Dom.escapeHtml(String(plan.note))}</p>` : '')
        + `</div></div></div>`);
      const headBtn = host.querySelector('.ba-plan__head');
      headBtn?.addEventListener('click', () => {
        this._planCollapsed = !this._planCollapsed;
        host.dataset.collapsed = String(this._planCollapsed);
        headBtn.setAttribute('aria-expanded', String(!this._planCollapsed));
      });
    },

    syncUserAvatar() {
      const root = document.getElementById('bloraAgentPage');
      if (!root) return;
      const user = window.app?.user || {};
      const avatar = typeof user.avatar === 'string' ? user.avatar.trim() : '';
      const safeUrl = /^(https?:\/\/|\/)[^\s"'()<>]+$/.test(avatar) ? avatar : '';
      const initial = Array.from(String(user.username || user.display_name || user.email || '我').trim())[0] || '我';
      const key = `${safeUrl}\n${initial}`;
      if (root._baAvatarKey === key) return;
      root._baAvatarKey = key;
      if (safeUrl) {
        root.style.setProperty('--ba-user-avatar', `url("${safeUrl.replace(/"/g, '%22')}") center / cover no-repeat, linear-gradient(150deg, #4ea8ff, #0a84ff)`);
        root.style.setProperty('--ba-user-initial', '""');
      } else {
        root.style.removeProperty('--ba-user-avatar');
        root.style.setProperty('--ba-user-initial', `"${initial.replace(/["\\]/g, '')}"`);
      }
    },

    renderThread(force = false, options = {}) {
      if (document.hidden || (watchLayout && !watchPageActive())) {
        this._watchRenderDirty = true;
        if (this._renderQueued) {
          this._renderQueued = false;
          clearTimeout(this._renderTimer);
          this._renderTimer = null;
        }
        return;
      }
      this._watchRenderDirty = false;
      this.syncUserAvatar();
      if (!force && this.streaming) {
        if (this._renderQueued) return;
        this._renderQueued = true;
        const delay = watchLayout ? 160 : 40;
        this._renderTimer = setTimeout(() => { this._renderQueued = false; this._renderTimer = null; this.renderThread(true); }, delay);
        return;
      }
      if (this._renderQueued) { this._renderQueued = false; clearTimeout(this._renderTimer); this._renderTimer = null; }
      this.renderLocalPlan();
      const thread = document.getElementById('baThread');
      if (!thread) return;
      thread.classList.toggle('ba-thread--watch', watchLayout);
      if (!this.messages.length && !this.localApprovals.length && !this.localInputs.length && !this.localInterrupted && !this.localRecap) {
        const title = this.mode === 'imagine' ? 'Imagine' : (this.mode === 'manage' ? 'Manage' : 'Chat');
        const description = this.mode === 'imagine'
          ? t('选择图像模型，描述想要的画面。')
          : (this.mode === 'manage' ? t('用对话管理实例。写入操作需要你点允许。') : (this.runLocation === 'local' ? t('选择本机连接器，开始新的 Blora 会话。') : t('选择模型，开始对话。')));
        setHTML(thread, `<blora-empty title="${title}" description="${Dom.escapeHtml(description)}"></blora-empty>`);
        return;
      }
      const messages = this.displayMessages();
      const blocks = this.messageBlocks(messages);
      const windowState = watchLayout
        ? (this._rowsForThreadWindow(thread, blocks) || this._threadWindow(thread, blocks))
        : null;
      const rows = windowState ? windowState.rows : this.messageRowsFromBlocks(blocks);
      if (windowState?.hasOlder) {
        rows.unshift(['thread:load-more', `<button type="button" class="ba-thread-history" data-thread-load-more>${t('加载更早的消息')}</button>`]);
      }
      if (windowState?.hasNewer) {
        rows.push(['thread:load-newer', `<button type="button" class="ba-thread-history" data-thread-load-newer>${t('最新')}</button>`]);
      }
      let html = this.localPendingHtml();
      if (this.pendingApproval && !messages.some(message => message.tool_call_id === this.pendingApproval.id)) {
        html += this.toolCard(this.pendingApproval.name, JSON.stringify(this.pendingApproval.arguments || {}, null, 2), true, this.pendingApproval.preview);
      }
      if (html) {
        for (const card of Dom.parseHTML(html).children) {
          const id = card.dataset.inputCard ? `input:${card.dataset.inputCard}`
            : card.dataset.approvalCard ? `approval:${card.dataset.approvalCard}`
              : card.hasAttribute('data-recap-card') ? 'recap' : `other:${rows.length}`;
          const source = this.localInputs.find(input => input.inputRequestId === card.dataset.inputCard);
          rows.push([`card:${id}`, card.outerHTML, source && JSON.stringify(source)]);
        }
      }
      const anchor = options.preserveScroll ? (() => {
        const scroller = followStateFor(thread).scroller;
        const state = followStateFor(thread);
        state.follow = false;
        thread.style.overflowAnchor = 'none';
        const row = options.preserveRow ? thread.querySelector(`[data-watch-row="${CSS.escape(options.preserveRow)}"]`) : null;
        return {
          scroller,
          state,
          height: scroller.scrollHeight,
          top: scroller.scrollTop,
          row,
          rowTop: row ? row.getBoundingClientRect().top : 0,
        };
      })() : null;
      updateThread(thread, rows, this.streaming || messages.some(message => message._new));
      if (thread._baThreadWindow) {
        const renderedRows = rows.length;
        const renderedNodes = thread.getElementsByTagName('*').length;
        if (renderedRows !== windowState.windowRows) thread._baThreadWindow.windowRows = renderedRows;
        thread._baThreadWindow.windowNodes = renderedNodes;
      }
      if (anchor) {
        const nextRow = options.preserveRow ? thread.querySelector(`[data-watch-row="${CSS.escape(options.preserveRow)}"]`) : null;
        const delta = anchor.height ? anchor.scroller.scrollHeight - anchor.height : 0;
        const top = anchor.row && nextRow
          ? anchor.scroller.scrollTop + (nextRow.getBoundingClientRect().top - anchor.rowTop)
          : anchor.top + Math.max(0, delta);
        anchor.state.programmatic = true;
        anchor.scroller.scrollTop = top;
        requestAnimationFrame(() => {
          anchor.state.programmatic = false;
          thread.style.removeProperty('overflow-anchor');
        });
      }
      const recapStar = thread.querySelector('[data-recap-star]');
      if (recapStar && !recapStar._loaderRaf) this.mountBloraLoader(recapStar, true);
      if (this.streaming) this.updateWorkStatus();
      for (const message of messages) if (message._new) {
        delete message._new;
        if (message._cacheOwner?._new) delete message._cacheOwner._new;
      }
      if (this._messageRenderCache?.messages === messages) {
        this._messageRenderCache.tail = this._messageTailSnapshot(this._messageRenderCache.source);
      }
      this._newApprovals.clear();
      this._newInputs.clear();
    },

    _threadWindow(thread, blocks) {
      if (!thread._baThreadWindow || thread._baThreadWindow.messages !== this.messages) {
        thread._baThreadWindow = {
          messages: this.messages,
          start: null,
          end: null,
          startKey: null,
          endKey: null,
          limitRows: watchLayout ? 24 : 80,
          limitNodes: watchLayout ? WATCH_THREAD_DOM_BUDGET : 1800,
          windowRows: 0,
          windowNodes: 0,
          forceTail: false,
          loadOlder: false,
        };
      }
      const state = thread._baThreadWindow;
      state.blocks = blocks;
      const previousFollow = followStateFor(thread).follow;
      let cache = state.cache?.blocks === blocks ? state.cache : null;
      if (!cache) {
        const counts = new Array(blocks.length);
        const blockIndex = new Map();
        let totalRows = 0;
        for (let i = 0; i < blocks.length; i += 1) {
          const count = this.blockRowCount(blocks[i]);
          counts[i] = count;
          totalRows += count;
          const key = this.blockKey(blocks[i]);
          if (!blockIndex.has(key)) blockIndex.set(key, i);
        }
        cache = { blocks, counts, blockIndex, blockRows: new Map(), totalRows };
      }
      const { counts, blockIndex, totalRows } = cache;
      const rowBudget = Math.max(24, Number(state.limitRows) || 24);
      const nodeBudget = Math.max(40, (Number(state.limitNodes) || WATCH_THREAD_DOM_BUDGET) - 2);
      const blockRowsCache = cache.blockRows;
      const blockRows = (index) => {
        const block = blocks[index];
        const version = Number(block?._version) || 0;
        const cached = blockRowsCache.get(index);
        const key = this.blockKey(block);
        if (!cached || cached.version !== version || cached.key !== key) {
          const rows = this.messageRowsForBlock(blocks[index]);
          const nodes = rows.reduce((sum, row) => sum + watchNodeCount(row[1]), 0);
          const next = { rows, nodes, count: counts[index], version, key };
          blockRowsCache.set(index, next);
          return next;
        }
        return cached;
      };
      const buildRange = (from, to) => {
        const rows = [];
        let visible = 0;
        let nodes = 0;
        for (let i = from; i < to; i += 1) {
          const block = blockRows(i);
          rows.push(...block.rows);
          visible += block.count;
          nodes += block.nodes;
        }
        return { start: from, end: to, rows, visible, nodes };
      };
      const tailRange = (end) => {
        let start = end;
        let visible = 0;
        let nodes = 0;
        while (start > 0) {
          const block = blockRows(start - 1);
          if (start < end && (visible + block.count > rowBudget || nodes + block.nodes > nodeBudget)) break;
          start -= 1;
          visible += block.count;
          nodes += block.nodes;
          if (visible >= rowBudget || nodes >= nodeBudget) break;
        }
        return buildRange(start, end);
      };
      const extendOlder = (from, to) => {
        if (from <= 0) return buildRange(from, to);
        let start = from;
        let visible = 0;
        let nodes = 0;
        for (let i = from; i < to; i += 1) {
          const block = blockRows(i);
          visible += block.count;
          nodes += block.nodes;
        }
        while (start > 0) {
          const block = blockRows(start - 1);
          if (visible + block.count > rowBudget || nodes + block.nodes > nodeBudget) break;
          start -= 1;
          visible += block.count;
          nodes += block.nodes;
        }
        if (start < from) return buildRange(start, to);
        // The current page already fills the node budget. Keep a short suffix
        // from the top of the current page so the first visible row can stay
        // anchored while an older page is inserted above it.
        const keepRowCap = Math.max(1, Math.min(8, Math.floor(rowBudget / 3)));
        const keepNodeCap = Math.max(12, Math.min(28, Math.floor(nodeBudget / 3)));
        let keepEnd = from;
        let keepRows = 0;
        let keepNodes = 0;
        while (keepEnd < to) {
          const block = blockRows(keepEnd);
          if (keepEnd > from && (keepRows + block.count > keepRowCap || keepNodes + block.nodes > keepNodeCap)) break;
          keepEnd += 1;
          keepRows += block.count;
          keepNodes += block.nodes;
          if (keepRows >= keepRowCap || keepNodes >= keepNodeCap) break;
        }
        const olderRowBudget = Math.max(0, rowBudget - keepRows);
        const olderNodeBudget = Math.max(0, nodeBudget - keepNodes);
        let startWithTail = from;
        let pageRows = 0;
        let pageNodes = 0;
        while (startWithTail > 0) {
          const block = blockRows(startWithTail - 1);
          if (pageRows + block.count > olderRowBudget || pageNodes + block.nodes > olderNodeBudget) break;
          startWithTail -= 1;
          pageRows += block.count;
          pageNodes += block.nodes;
          if (pageRows >= olderRowBudget || pageNodes >= olderNodeBudget) break;
        }
        if (startWithTail < from) return buildRange(startWithTail, keepEnd);
        // A single block larger than the whole budget still needs a usable
        // older window, even though it cannot share space with the anchor.
        let end = from;
        pageRows = 0;
        pageNodes = 0;
        while (end > 0) {
          const block = blockRows(end - 1);
          if (end < from && (pageRows + block.count > rowBudget || pageNodes + block.nodes > nodeBudget)) break;
          end -= 1;
          pageRows += block.count;
          pageNodes += block.nodes;
          if (pageRows >= rowBudget || pageNodes >= nodeBudget) break;
        }
        return buildRange(end, from);
      };
      let window;
      if (state.forceTail) {
        window = tailRange(blocks.length);
        state.forceTail = false;
      } else if (previousFollow && !state.loadOlder) {
        window = tailRange(blocks.length);
      } else if (state.start == null) {
        window = tailRange(blocks.length);
      } else if (state.loadOlder && state.start > 0) {
        window = extendOlder(state.start, state.end ?? blocks.length);
        state.loadOlder = false;
        state.limitRows = rowBudget;
      } else {
        state.loadOlder = false;
        const startIndex = state.startKey != null && blockIndex.has(state.startKey)
          ? blockIndex.get(state.startKey)
          : Math.max(0, Math.min(state.start, blocks.length));
        const endIndex = state.end != null
          ? Math.max(startIndex, Math.min(state.end, blocks.length))
          : blocks.length;
        if (endIndex < blocks.length) {
          window = buildRange(startIndex, endIndex);
        } else {
          window = tailRange(blocks.length);
        }
      }
      if (!window.rows.length) window = tailRange(blocks.length);
      state.cache = cache;
      state.start = window.start;
      state.end = window.end;
      state.windowRows = window.visible;
      state.windowNodes = window.nodes;
      state.startKey = blocks[state.start] ? this.blockKey(blocks[state.start]) : null;
      state.endKey = blocks[state.end] ? this.blockKey(blocks[state.end]) : null;
      let hiddenOlder = 0;
      for (let i = 0; i < window.start; i += 1) hiddenOlder += counts[i];
      let hiddenNewer = 0;
      for (let i = window.end; i < counts.length; i += 1) hiddenNewer += counts[i];
      return {
        start: state.start,
        end: state.end,
        excludedRows: totalRows - state.windowRows,
        hiddenOlder,
        hiddenNewer,
        windowRows: state.windowRows,
        windowNodes: state.windowNodes,
        rows: window.rows,
        previousFollow,
        hasOlder: hiddenOlder > 0,
        hasNewer: hiddenNewer > 0,
      };
    },

    _loadMoreThreadHistory(thread) {
      const state = thread?._baThreadWindow;
      if (!state || state.start === null || state.start <= 0) return;
      state.limitRows = watchLayout ? 24 : Math.max(80, (Number(state.limitRows) || 80) + 80);
      state.loadOlder = true;
      state.forceTail = false;
      state.cache = null;
      this.renderThread(true, {
        preserveScroll: true,
        preserveRow: state.startKey || null,
      });
    },

    _loadLatestThreadHistory(thread) {
      const state = thread?._baThreadWindow;
      if (!state) return;
      state.startKey = null;
      state.endKey = null;
      state.start = null;
      state.end = null;
      state.limitRows = watchLayout ? 24 : 80;
      state.limitNodes = watchLayout ? WATCH_THREAD_DOM_BUDGET : 1800;
      state.forceTail = true;
      state.loadOlder = false;
      const follow = thread ? followStateFor(thread) : null;
      if (follow) follow.follow = true;
      this.renderThread(true);
    },

    _invalidateMessageRenderCache() {
      this._messageRenderCache = null;
    },

    _rebuildDisplayMessages() {
      // Older transcripts can hold an assistant row created by the first text
      // delta before the thinking that preceded it. Merge split reasoning rows
      // and put that thinking back in front of the answer it belongs to.
      const source = Array.isArray(this.messages) ? this.messages : [];
      const messages = [];
      const entryBySource = new WeakMap();
      const rowIds = this._messageRowIds || (this._messageRowIds = new WeakMap());
      let assistantTexts = new Set();
      for (let i = 0; i < source.length; i += 1) {
        const item = source[i];
        const normalized = normalizeMessage(item, i);
        if (!normalized) continue;
        if (normalized.role === 'reasoning' && messages[messages.length - 1]?.role === 'reasoning') {
          const previous = messages[messages.length - 1];
          previous.content = `${previous.content || ''}${previous.content ? '\n' : ''}${normalized.content || ''}`;
          previous._endSourceIndex = i;
          const left = Number(previous.connector_sequence);
          const right = Number(normalized.connector_sequence);
          if (Number.isFinite(right) && (!Number.isFinite(left) || right < left)) previous.connector_sequence = right;
          continue;
        }
        if (normalized.role === 'assistant' && !normalized.tool_calls
          && !normalized.content.trim() && !normalized.reasoning.trim()) continue;
        if (normalized.role === 'user') assistantTexts.clear();
        if (normalized.role === 'assistant' && !normalized.tool_calls && normalized.content.trim() !== '') {
          const norm = normalized.content.trim();
          if (assistantTexts.has(norm)) continue;
          assistantTexts.add(norm);
        }
        let rowId = rowIds.get(item);
        if (!rowId) {
          rowId = (this._messageRowId || 0) + 1;
          this._messageRowId = rowId;
          rowIds.set(item, rowId);
        }
        normalized._rowId = rowId;
        messages.push(normalized);
        entryBySource.set(item, normalized);
      }
      for (let index = 0; index < messages.length - 1; index += 1) {
        const answer = messages[index];
        const thinking = messages[index + 1];
        const answerSeq = Number(answer.connector_sequence);
        const thinkingSeq = Number(thinking.connector_sequence);
        if (answer.role === 'assistant' && thinking.role === 'reasoning'
          && Number.isFinite(answerSeq) && Number.isFinite(thinkingSeq)
          && thinkingSeq < answerSeq) {
          messages[index] = thinking;
          messages[index + 1] = answer;
          index += 1;
        }
      }
      this._messageRenderCache = {
        source,
        sourceLength: source.length,
        tail: this._messageTailSnapshot(source),
        messages,
        entryBySource,
        blocks: null,
        blocksValid: false,
        blockByMessage: null,
      };
      return messages;
    },

    _messageTailSnapshot(source) {
      const values = [];
      const start = Math.max(0, source.length - 8);
      for (let i = start; i < source.length; i += 1) {
        const item = source[i];
        if (!item || typeof item !== 'object') {
          values.push({ item, valid: false });
          continue;
        }
        const meta = item.tool_calls && typeof item.tool_calls === 'object' ? item.tool_calls : null;
        values.push({
          item,
          valid: true,
          role: item.role,
          content: item.content,
          reasoning: item.reasoning,
          toolName: item.tool_name,
          toolCallId: item.tool_call_id,
          sequence: item.connector_sequence,
          queued: Boolean(item._queued),
          fresh: Boolean(item._new),
          shareOffer: Boolean(item._shareOffer),
          shareAnswered: Boolean(item._shareAnswered),
          shareDismissed: Boolean(item._shareDismissed),
          attachments: item.attachments,
          meta,
          status: meta?.status,
          error: meta?.error,
          metaName: meta?.name,
          metaArguments: meta?.arguments,
        });
      }
      return values;
    },

    _tailSnapshotMatches(previous, source) {
      if (!previous || previous.length !== Math.min(8, source.length)) return false;
      for (let offset = 0; offset < previous.length; offset += 1) {
        const saved = previous[offset];
        const index = Math.max(0, source.length - 8) + offset;
        const item = source[index];
        if (saved.item !== item) return false;
        if (!saved.valid) {
          if (item && typeof item === 'object') return false;
          continue;
        }
        if (!item || typeof item !== 'object' || item.role !== saved.role
          || item.content !== saved.content || item.reasoning !== saved.reasoning
          || item.tool_name !== saved.toolName || item.tool_call_id !== saved.toolCallId
          || item.connector_sequence !== saved.sequence
          || Boolean(item._queued) !== saved.queued || Boolean(item._new) !== saved.fresh
          || Boolean(item._shareOffer) !== saved.shareOffer
          || Boolean(item._shareAnswered) !== saved.shareAnswered
          || Boolean(item._shareDismissed) !== saved.shareDismissed
          || item.attachments !== saved.attachments) return false;
        const meta = item.tool_calls && typeof item.tool_calls === 'object' ? item.tool_calls : null;
        if ((meta === null) !== (saved.meta === null)) return false;
        if (meta && (meta !== saved.meta || meta.status !== saved.status
          || meta.error !== saved.error || meta.name !== saved.metaName
          || meta.arguments !== saved.metaArguments)) return false;
      }
      return true;
    },

    displayMessages() {
      const source = Array.isArray(this.messages) ? this.messages : [];
      const cache = this._messageRenderCache;
      if (!cache || cache.source !== source || cache.sourceLength !== source.length) {
        return this._rebuildDisplayMessages();
      }
      if (this._tailSnapshotMatches(cache.tail, source)) return cache.messages;
      // Streaming updates usually mutate only the last few source rows. Refresh
      // those wrappers in place so 5,000-message transcripts avoid a full copy
      // and regroup on every delta.
      const start = Math.max(0, source.length - 8);
      let structuralChange = false;
      const updatedMessages = new Set();
      for (let i = start; i < source.length; i += 1) {
        const item = source[i];
        if (!item || typeof item !== 'object') {
          structuralChange = true;
          break;
        }
        const entry = cache.entryBySource.get(item);
        if (!entry) {
          structuralChange = true;
          break;
        }
        if (entry.role !== item.role) {
          structuralChange = true;
          break;
        }
        const meta = item.tool_calls && typeof item.tool_calls === 'object' ? item.tool_calls : null;
        const savedMeta = entry._cacheToolCalls;
        if ((meta === null) !== (savedMeta === null)) {
          structuralChange = true;
          break;
        }
        const nextContent = messageText(item.content);
        const nextReasoning = messageText(item.reasoning);
        if (entry.content.trim() === '' && nextContent.trim() !== ''
          && item.role === 'assistant' && !item.tool_calls) {
          structuralChange = true;
          break;
        }
        entry.content = nextContent;
        entry.reasoning = nextReasoning;
        entry._queued = item._queued;
        entry._new = item._new;
        entry._shareOffer = item._shareOffer;
        entry._shareAnswered = item._shareAnswered;
        entry._shareDismissed = item._shareDismissed;
        entry.attachments = item.attachments;
        entry.tool_name = item.tool_name;
        entry.tool_call_id = item.tool_call_id;
        entry.connector_sequence = item.connector_sequence;
        entry._cacheToolCalls = meta ? {
          ref: meta,
          status: meta.status,
          error: meta.error,
          name: meta.name,
          arguments: meta.arguments,
        } : null;
        updatedMessages.add(entry);
      }
      if (structuralChange) return this._rebuildDisplayMessages();
      cache.tail = this._messageTailSnapshot(source);
      cache.blocksValid = true;
      if (cache.blocks && cache.blockByMessage) {
        const touched = new Set();
        for (const message of updatedMessages) {
          const block = cache.blockByMessage.get(message);
          if (block) touched.add(block);
        }
        for (const block of touched) {
          block._version = (block._version || 0) + 1;
          if (block.type !== 'activity') continue;
          const tools = block.items.filter(item => item.role === 'tool');
          const thoughts = block.items.filter(item => item.role === 'reasoning');
          block._tools = tools;
          block._thoughts = thoughts;
          block._rowCount = tools.length >= 3 || (!tools.length && thoughts.length >= 2)
            ? 1
            : block.items.length;
        }
      }
      return cache.messages;
    },

    messagesHtml() {
      return this.messageRows().map(([, html]) => html).join('');
    },

    messageRows() {
      return this.messageRowsFromBlocks(this.messageBlocks());
    },

    messageBlocks(messages = this.displayMessages()) {
      const cache = this._messageRenderCache;
      if (messages === cache?.messages && cache.blocksValid && cache.blocks) return cache.blocks;
      // 与本机会话时间线一致：连续工具/思考折叠为摘要行，用户/助手消息作为分段边界。
      const blocks = [];
      for (const message of messages) {
        const isActivity = message.role === 'reasoning'
          || (message.role === 'tool' && message.tool_calls && typeof message.tool_calls === 'object' && message.tool_calls.status);
        if (!isActivity) {
          blocks.push({ type: 'message', message });
          continue;
        }
        const last = blocks[blocks.length - 1];
        if (last && last.type === 'activity') last.items.push(message);
        else blocks.push({ type: 'activity', items: [message] });
      }
      for (const block of blocks) {
        block._version = 0;
        if (block.type === 'message') {
          block._rowCount = 1;
          block._key = `${block.message._rowId}:${block.message.role}`;
          continue;
        }
        const tools = block.items.filter(item => item.role === 'tool');
        const thoughts = block.items.filter(item => item.role === 'reasoning');
        block._tools = tools;
        block._thoughts = thoughts;
        block._rowCount = tools.length >= 3 || (!tools.length && thoughts.length >= 2)
          ? 1
          : block.items.length;
        if (tools.length >= 3) block._key = `${block.items[0]._rowId}:group`;
        else if (!tools.length && thoughts.length >= 2) block._key = `${block.items[0]._rowId}:thoughts`;
        else block._key = block.items.map(item => `${item._rowId}:${item.role}`).join('|');
      }
      if (messages === cache?.messages) {
        cache.blocks = blocks;
        cache.blocksValid = true;
        cache.blockByMessage = new Map();
        for (const block of blocks) {
          if (block.type === 'message') cache.blockByMessage.set(block.message, block);
          else for (const item of block.items) cache.blockByMessage.set(item, block);
        }
      }
      return blocks;
    },

    blockRowCount(block) {
      if (Number.isInteger(block._rowCount)) return block._rowCount;
      if (block.type === 'message') return 1;
      const tools = block.items.filter(item => item.role === 'tool');
      const thoughts = block.items.filter(item => item.role === 'reasoning');
      if (tools.length >= 3 || (!tools.length && thoughts.length >= 2)) return 1;
      return block.items.length;
    },

    blockKey(block) {
      if (block._key) return block._key;
      if (block.type === 'message') return `${block.message._rowId}:${block.message.role}`;
      const tools = block.items.filter(item => item.role === 'tool');
      const thoughts = block.items.filter(item => item.role === 'reasoning');
      if (tools.length >= 3) return `${block.items[0]._rowId}:group`;
      if (!tools.length && thoughts.length >= 2) return `${block.items[0]._rowId}:thoughts`;
      return block.items.map(item => `${item._rowId}:${item.role}`).join('|');
    },

    messageRowsForBlock(block) {
      if (block.type === 'message') {
        const key = this.blockKey(block);
        return [[key, this.bubbleHtml(block.message, key), null, block.message, block.message._rowId]];
      }
      const tools = block._tools || (block._tools = block.items.filter(item => item.role === 'tool'));
      const thoughts = block._thoughts || (block._thoughts = block.items.filter(item => item.role === 'reasoning'));
      if (tools.length >= 3) return [[this.blockKey(block), this.toolSummaryHtml(block.items, tools, thoughts)]];
      if (!tools.length && thoughts.length >= 2) return [[this.blockKey(block), this.thinkingSummaryHtml(thoughts)]];
      return block.items.map(item => [
        `${item._rowId}:${item.role}`,
        item.role === 'tool' ? this.localToolCard(item) : this.reasoningHtml(item),
        null,
        null,
        item._rowId,
      ]);
    },

    messageRowsFromBlocks(blocks, start = 0) {
      return blocks.slice(start).flatMap((block) => {
        if (block.type === 'message') return [[this.blockKey(block), this.bubbleHtml(block.message), null, block.message, block.message._rowId]];
        const tools = block._tools || (block._tools = block.items.filter(item => item.role === 'tool'));
        const thoughts = block._thoughts || (block._thoughts = block.items.filter(item => item.role === 'reasoning'));
        if (tools.length >= 3) return [[this.blockKey(block), this.toolSummaryHtml(block.items, tools, thoughts)]];
        if (!tools.length && thoughts.length >= 2) return [[this.blockKey(block), this.thinkingSummaryHtml(thoughts)]];
        return block.items.map(item => [
          `${item._rowId}:${item.role}`,
          item.role === 'tool' ? this.localToolCard(item) : this.reasoningHtml(item),
          null,
          null,
          item._rowId,
        ]);
      });
    },

    toolEvent(message) {
      const meta = message.tool_calls && typeof message.tool_calls === 'object' ? message.tool_calls : {};
      let args = meta.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch (_) { args = null; }
      }
      return {
        type: 'tool_call',
        name: message.tool_name || 'tool',
        argsObj: args && typeof args === 'object' ? args : null,
        argsPreview: meta.arguments == null
          ? ''
          : (typeof meta.arguments === 'string' ? meta.arguments : JSON.stringify(meta.arguments)),
        resultPreview: String(message.content || ''),
        is_error: meta.status === 'failed',
      };
    },

    toolSummaryHtml(items, tools, thoughts) {
      const counts = {};
      const hashes = [];
      let errors = 0;
      let running = false;
      for (const message of tools) {
        const meta = message.tool_calls && typeof message.tool_calls === 'object' ? message.tool_calls : {};
        if (meta.status === 'failed') errors += 1;
        if (meta.status === 'running') running = true;
        const event = this.toolEvent(message);
        const category = typeof classifyToolEvent === 'function' ? classifyToolEvent(event) : 'other';
        counts[category] = (counts[category] || 0) + 1;
        if (category === 'commit' && typeof extractCommitHashFromText === 'function') {
          const hash = extractCommitHashFromText(event.resultPreview);
          if (hash && !hashes.includes(hash)) hashes.push(hash);
        }
      }
      const sentence = typeof summarySentence === 'function'
        ? summarySentence(counts, hashes, t, thoughts.length)
        : '';
      const label = sentence || Dom.escapeHtml(t('执行了 {count} 次工具调用', { count: tools.length }));
      const errorTag = errors ? `<span class="ba-activity__error">${errors} ${t('项失败')}</span>` : '';
      const open = running || (this.streaming && !this.localAssistant);
      const included = watchLayout ? items.slice(-WATCH_ACTIVITY_ITEM_LIMIT) : items;
      const omitted = items.length - included.length;
      const omittedHtml = omitted > 0
        ? `<div class="ba-activity__omitted">${t('另有 {count} 项已省略', { count: omitted })}</div>`
        : '';
      return `<details class="ba-activity${items.some(item => item._new) ? ' cr-fade-in' : ''}"${open ? ' open' : ''}>
        <summary class="ba-activity__line">
          <span class="ba-activity__dot" aria-hidden="true"></span>
          <span class="ba-activity__text">${label}</span>
          ${errorTag}
          <span class="ba-activity__count">${tools.length} ${t('次操作')}</span>
        </summary>
        <div class="ba-activity__items">${omittedHtml}${included.map(item => (item.role === 'tool' ? this.localToolCard(item) : this.reasoningHtml(item))).join('')}</div>
      </details>`;
    },

    thinkingSummaryHtml(thoughts) {
      const open = !!(this.streaming && !this.localAssistant);
      const included = watchLayout ? thoughts.slice(-WATCH_ACTIVITY_ITEM_LIMIT) : thoughts;
      const omitted = thoughts.length - included.length;
      const omittedHtml = omitted > 0
        ? `<div class="ba-activity__omitted">${t('另有 {count} 项已省略', { count: omitted })}</div>`
        : '';
      return `<details class="ba-activity ba-activity--thinking${thoughts.some(item => item._new) ? ' cr-fade-in' : ''}"${open ? ' open' : ''}>
        <summary class="ba-activity__line">
          <span class="ba-activity__dot ba-activity__dot--thinking" aria-hidden="true"></span>
          <span class="ba-activity__text">${t('已深度思考')}</span>
          <span class="ba-activity__count">${thoughts.length} ${t('段思考')} · ${t('展开全部')}</span>
        </summary>
        <div class="ba-activity__items">${omittedHtml}${included.map(message => this.reasoningHtml(message)).join('')}</div>
      </details>`;
    },

    reasoningHtml(message) {
      const text = String(message.content || '');
      if (!text) return '';
      return `<details class="ba-thinking-detail${message._new ? ' cr-fade-in' : ''}"><summary><span class="ba-activity__dot ba-activity__dot--thinking" aria-hidden="true"></span><span>${t('思考')}</span></summary><pre>${Dom.escapeHtml(text)}</pre></details>`;
    },

    localInputCard(item) {
      const questions = Array.isArray(item.questions) && item.questions.length
        ? item.questions
        : [{
          id: 'legacy',
          kind: (item.options || []).length ? 'single' : 'text',
          question: item.question || '',
          options: (item.options || []).map(label => ({ label, other: false })),
        }];
      const current = this.localQuestionPage(item.inputRequestId, questions.length);
      const body = questions
        .map((question, index) => this.localQuestionHtml(item, question, index, index !== current))
        .join('');
      const pager = questions.length > 1
        ? `<div class="ba-question-nav">`
          + `<button type="button" class="blora-button" data-variant="ghost" data-size="icon" data-question-prev aria-label="${Dom.escapeHtml(t('上一题'))}"${current === 0 ? ' disabled' : ''}><span data-fluent-icon="chevron-left-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>`
          + `<span class="ba-question-nav__count" data-question-page-label>${current + 1} / ${questions.length}</span>`
          + `<button type="button" class="blora-button" data-variant="ghost" data-size="icon" data-question-next aria-label="${Dom.escapeHtml(t('下一题'))}"${current === questions.length - 1 ? ' disabled' : ''}><span data-fluent-icon="chevron-right-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>`
          + `</div>`
        : '';
      return `<article class="ba-card${this._newInputs.has(item.inputRequestId) ? ' cr-fade-in' : ''}" data-input-card="${Dom.escapeHtml(item.inputRequestId)}"><header><span>${t('本机提问')}</span>${pager}</header>${body}<div class="ba-card__actions"><button type="button" class="blora-button" data-variant="primary" data-size="sm" data-local-input="${Dom.escapeHtml(item.inputRequestId)}" data-run-id="${Dom.escapeHtml(item.runId)}">${t('回答')}</button></div></article>`;
    },

    localQuestionPage(inputRequestId, count) {
      const saved = Number(this.questionPages?.[inputRequestId] || 0);
      return Math.max(0, Math.min(Number.isFinite(saved) ? saved : 0, Math.max(0, count - 1)));
    },

    setQuestionPage(inputRequestId, index, focus = false) {
      const card = document.querySelector(`[data-input-card="${CSS.escape(inputRequestId)}"]`);
      if (!card) return;
      const questions = [...card.querySelectorAll('[data-question-index]')];
      if (!questions.length) return;
      const next = Math.max(0, Math.min(Number(index) || 0, questions.length - 1));
      this.questionPages[inputRequestId] = next;
      questions.forEach((question, questionIndex) => {
        question.hidden = questionIndex !== next;
      });
      const label = card.querySelector('[data-question-page-label]');
      if (label) label.textContent = `${next + 1} / ${questions.length}`;
      const previous = card.querySelector('[data-question-prev]');
      const following = card.querySelector('[data-question-next]');
      if (previous) previous.disabled = next === 0;
      if (following) following.disabled = next === questions.length - 1;
      if (focus) questions[next].querySelector('input, textarea')?.focus({ preventScroll: true });
    },

    moveQuestion(inputRequestId, delta) {
      const card = document.querySelector(`[data-input-card="${CSS.escape(inputRequestId)}"]`);
      if (!card) return;
      const count = card.querySelectorAll('[data-question-index]').length;
      this.setQuestionPage(inputRequestId, this.localQuestionPage(inputRequestId, count) + delta);
    },

    localQuestionHtml(item, question, index, hidden = false) {
      const kind = String(question.kind || 'text');
      const prompt = `<p class="ba-question__text"><strong>${index + 1}.</strong> ${question.header ? `<small class="ba-question__header">${Dom.escapeHtml(question.header)}</small>` : ''}${Dom.escapeHtml(question.question || '')}</p>`;
      const wrapper = inner => `<div class="ba-question" data-question-index="${index}" data-kind="${Dom.escapeHtml(kind)}"${hidden ? ' hidden' : ''}>${inner}</div>`;
      if (kind === 'text' || kind === 'folder' || kind === 'file') {
        const placeholder = kind === 'folder'
          ? t('工作区内的文件夹路径')
          : kind === 'file' ? t('工作区内的文件路径') : t('请输入回答');
        return wrapper(`${prompt}<input class="blora-input" data-local-question="${index}" placeholder="${placeholder}">`);
      }
      const options = Array.isArray(question.options) && question.options.length
        ? question.options
        : (kind === 'boolean' ? [{ label: '是' }, { label: '否' }, { label: '其他', other: true }] : []);
      const inputType = kind === 'multi' ? 'checkbox' : 'radio';
      const name = `cr-q-${item.inputRequestId}-${index}`;
      const choices = options.map(option => {
        const choice = option && typeof option === 'object' ? option : { label: String(option ?? '') };
        const label = String(choice.label || '');
        const value = choice.other ? '__other__' : label;
        const description = choice.description
          ? `<small class="ba-question__hint">${Dom.escapeHtml(choice.description)}</small>`
          : '';
        const otherAttr = choice.other ? ` data-local-other-check="${index}"` : '';
        const otherInput = choice.other
          ? `<input class="blora-input" data-local-other="${index}" placeholder="${t('请输入“其他”内容')}">`
          : '';
        return `<label class="ba-choice"><input type="${inputType}" name="${Dom.escapeHtml(name)}" data-local-choice="${index}" data-choice-label="${Dom.escapeHtml(value)}" value="${Dom.escapeHtml(value)}"${otherAttr}> <span>${Dom.escapeHtml(label)}</span>${description}</label>${otherInput}`;
      }).join('');
      return wrapper(`${prompt}<div class="ba-question__choices">${choices}</div>`);
    },

    questionAnswerTitle(question) {
      const header = String(question?.header || '').trim();
      const raw = String(header || question?.question || '').split('\n')[0];
      const title = Array.from(raw.replace(/[：:]/g, '')).slice(0, 80).join('').trim();
      return title || '问题';
    },

    composeLocalInputAnswer(item) {
      const card = document.querySelector(`[data-input-card="${CSS.escape(item.inputRequestId)}"]`);
      if (!card) return { error: t('提问卡片已失效') };
      const questions = Array.isArray(item.questions) && item.questions.length
        ? item.questions
        : [{ kind: 'text', question: item.question || '' }];
      const lines = [];
      for (let index = 0; index < questions.length; index += 1) {
        const question = questions[index];
        const kind = String(question.kind || 'text');
        let value = '';
        if (kind === 'text' || kind === 'folder' || kind === 'file') {
          value = String(card.querySelector(`[data-local-question="${index}"]`)?.value || '').trim();
        } else if (kind === 'multi') {
          const selected = [...card.querySelectorAll(`[data-local-choice="${index}"]:checked`)]
            .map(input => input.dataset.choiceLabel || '')
            .filter(label => label && label !== '__other__');
          if (card.querySelector(`[data-local-other-check="${index}"]:checked`)) {
            const other = String(card.querySelector(`[data-local-other="${index}"]`)?.value || '').trim();
            if (!other) return { error: t('请填写“其他”内容'), index };
            selected.push(other);
          }
          value = selected.join(', ');
        } else {
          const checked = card.querySelector(`[data-local-choice="${index}"]:checked`);
          if (checked?.dataset.choiceLabel === '__other__') {
            value = String(card.querySelector(`[data-local-other="${index}"]`)?.value || '').trim();
            if (!value) return { error: t('请填写“其他”内容'), index };
          } else {
            value = checked?.dataset.choiceLabel || '';
          }
        }
        if (!value) return { error: t('请回答每一道题'), index };
        lines.push(`${index + 1}. ${this.questionAnswerTitle(question)}：${value}`);
      }
      return { answer: lines.join('\n') };
    },

    recapHtml(message) {
      const meta = message.tool_calls || {};
      const labels = { completed: t('复核通过'), incomplete: t('尚未完成，继续执行'), paused: t('已暂停'),
        impossible: t('无法完成'), failed: t('复核失败，任务完成情况未确认') };
      const status = Object.hasOwn(labels, meta.status) ? meta.status : 'failed';
      const sections = [[t('判定依据'), meta.reasons], [t('验证证据'), meta.evidence], [t('待完成'), meta.remaining]]
        .filter(([, values]) => Array.isArray(values) && values.length)
        .map(([name, values]) => `<strong>${name}</strong><ul>${values.map(value => `<li>${Dom.escapeHtml(value)}</li>`).join('')}</ul>`).join('');
      const title = `<strong>${labels[status]}</strong><small>${t('完成度复核')} · ${Number(meta.cycle) || 1}</small>`;
      const summary = message.content ? `<p>${Dom.escapeHtml(message.content)}</p>` : '';
      const needed = meta.neededFromUser ? `<p>${Dom.escapeHtml(meta.neededFromUser)}</p>` : '';
      return `<article class="ba-recap" data-status="${status}">${title}${summary}${needed}${sections ? `<details><summary>${t('复核详情')}</summary>${sections}</details>` : ''}</article>`;
    },

    localPendingHtml() {
      if (this.runLocation !== 'local') return '';
      const approvalCards = this.localApprovals.map(item => `<article class="ba-card${this._newApprovals.has(item.approvalId) ? ' cr-fade-in' : ''}" data-approval-card="${Dom.escapeHtml(item.approvalId)}">`
        + `<header><span>${Dom.escapeHtml(item.capability || t('本机审批'))}</span><span class="blora-tag" data-variant="warning">${t('等待审批')}</span></header>`
        + `<pre>${Dom.escapeHtml(item.summary || '')}</pre>`
        + `<div class="ba-card__actions"><button type="button" class="blora-button" data-variant="primary" data-size="sm" data-local-approval="${Dom.escapeHtml(item.approvalId)}" data-run-id="${Dom.escapeHtml(item.runId)}" data-decision="allow">${t('允许')}</button><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-local-approval="${Dom.escapeHtml(item.approvalId)}" data-run-id="${Dom.escapeHtml(item.runId)}" data-decision="deny">${t('拒绝')}</button></div></article>`).join('');
      const inputCards = this.localInputs.map(item => this.localInputCard(item)).join('');
      let recapCard = '';
      if (this.localRecap?.status === 'reviewing') {
        recapCard = `<div class="ba-recap" data-recap-card role="status"><svg data-recap-star class="ba-loader-svg" viewBox="0 0 100 100" width="16" height="16" aria-hidden="true"></svg> ${t('正在复核任务完成情况')} · ${Number(this.localRecap.cycle) || 1}</div>`;
      } else if (this.localRecap?.status === 'paused') {
        const hasCard = this.latestRecapRow()?.tool_calls?.status === 'paused';
        recapCard = `<div class="ba-recap" data-recap-card>${hasCard ? '' : `<p>${Dom.escapeHtml(this.localRecap.neededFromUser || this.localRecap.summary)}</p>`}<button type="button" class="blora-button" data-variant="primary" data-size="sm" data-local-recap-resume>${t('补充信息后继续')}</button></div>`;
      }
      const interrupted = this.localInterrupted ? `<article class="ba-card"><header><span>${t('运行已中断')}</span></header><p>${this.localReviewReady ? t('人工核查已记录。确认连接器恢复在线后继续。') : t('连接器已离线或运行停止，系统不会自动重试。请先在本机确认状态，再执行人工核查。')}</p><button type="button" class="blora-button" data-variant="primary" data-size="sm" data-local-review="${Dom.escapeHtml(this.localInterrupted)}">${this.localReviewReady ? t('继续运行') : t('人工核查')}</button></article>` : '';
      return recapCard + approvalCards + inputCards + interrupted;
    },

    bubbleHtml(message, rowKey = null) {
      const cacheOwner = message._cacheOwner;
      const cached = cacheOwner?._baBubbleCache;
      const watchMode = watchLayout && message.role !== 'system';
      const watchKey = rowKey ?? `${message._rowId || ''}:${message.role}`;
      const watchExpanded = watchMode && this._watchExpandedRows?.has(watchKey)
        && String(message.content || '').length <= WATCH_MESSAGE_CHAR_LIMIT;
      const cacheable = message.role === 'user' || message.role === 'assistant' || message.role === 'system';
      const meta = message.tool_calls && typeof message.tool_calls === 'object' ? message.tool_calls : null;
      const cachedMeta = cached?._meta;
      if (cacheable && cached
        && cached.role === message.role
        && cached.content === message.content
        && cached.reasoning === message.reasoning
        && cached.queued === message._queued
        && cached.new === message._new
        && cached.shareOffer === message._shareOffer
        && cached.shareAnswered === message._shareAnswered
        && cached.shareDismissed === message._shareDismissed
        && cached.attachments === message.attachments
        && cached.toolName === message.tool_name
        && cached.toolCallId === message.tool_call_id
        && cached.sequence === message.connector_sequence
        && (!meta || (cachedMeta && cachedMeta.ref === meta
          && cachedMeta.status === meta.status
          && cachedMeta.error === meta.error
          && cachedMeta.name === meta.name
          && cachedMeta.arguments === meta.arguments))
        && (Boolean(meta) === Boolean(cachedMeta))
        && cached.watchKey === watchKey
        && cached.watchMode === watchMode
        && cached.watchExpanded === watchExpanded) {
        return cached.html;
      }
      const html = (() => {
      if (message.role === 'recap') return this.recapHtml(message);
      if (message.role === 'system') {
        return `<div class="ba-notice${message._new ? ' cr-fade-in' : ''}">${this.renderRich(message.content || '')}</div>`;
      }
      if (message.role === 'reasoning') {
        return this.reasoningHtml(message);
      }
      if (message.role === 'tool') {
        if (message.tool_calls && typeof message.tool_calls === 'object' && message.tool_calls.status) {
          return this.localToolCard(message);
        }
        const pending = this.pendingApproval && this.pendingApproval.id === message.tool_call_id;
        const card = this.toolCard(message.tool_name || 'tool', message.content, pending, pending ? this.pendingApproval.preview : null);
        const gallery = this.messageImageGallery(message.attachments, message.content);
        const ask = this.shareAskHtml(message);
        return gallery || ask ? `<div class="ba-tool-wrap">${card}${gallery}${ask}</div>` : card;
      }
      const role = message.role === 'user' ? 'user' : 'assistant';
      const queuedTag = role === 'user' && message._queued
        ? `<span class="ba-queued-tag">${t('已排队 · 将注入当前任务')}</span>` : '';
      const raw = String(message.content || '');
      let content;
      let watchToggle = '';
      if (watchMode) {
        const preview = watchTextPreview(raw);
        const markdownComplex = role === 'assistant' && watchMarkdownNeedsPreview(raw);
        const shouldPreview = preview.truncated || markdownComplex;
        if (shouldPreview && !watchExpanded) {
          // Long messages keep the original content untouched and only render
          // the head/tail excerpt in a single text node.
          content = `<div class="ba-watch-text">${Dom.escapeHtml(preview.preview)}</div>`;
        } else if (shouldPreview && preview.truncated) {
          // Very large messages always expand as one plain text node. Markdown
          // for a 100 KB document would create thousands of nodes on a watch.
          content = `<div class="ba-watch-text">${Dom.escapeHtml(raw)}</div>`;
        } else if (shouldPreview) {
          const rich = role === 'user'
            ? `<div class="ba-watch-text">${Dom.escapeHtml(raw)}</div>`
            : this.renderRich(raw, { cache: false });
          content = watchNodeCount(rich) <= 90
            ? rich
            : `<div class="ba-watch-text">${Dom.escapeHtml(raw)}</div>`;
        } else {
          content = role === 'user' ? Dom.escapeHtml(raw) : this.renderRich(raw);
        }
        if (shouldPreview && !preview.truncated) {
          const label = watchExpanded ? t('收起') : t('展开全部');
          watchToggle = `<button type="button" class="ba-watch-expand" data-watch-expand="${Dom.escapeHtml(watchKey)}" aria-expanded="${String(watchExpanded)}">${label}</button>`;
        }
      } else {
        content = role === 'user' ? Dom.escapeHtml(raw).replace(/\n/g, '<br>') : this.renderRich(raw);
      }
      const reasoning = message.reasoning
        ? `<details class="ba-thinking-detail"><summary><span class="ba-activity__dot ba-activity__dot--thinking" aria-hidden="true"></span><span>${t('思考')}</span></summary><pre>${Dom.escapeHtml(watchMode ? watchTextPreview(message.reasoning).preview : String(message.reasoning))}</pre></details>`
        : '';
      const attachments = role === 'user' ? this.messageAttachmentsHtml(message.attachments) : '';
      const gallery = role === 'assistant' ? this.messageImageGallery(message.attachments, raw) : '';
      const indexAttr = Number.isFinite(message._sourceIndex) ? ` data-msg-index="${message._sourceIndex}"` : '';
      const rowAttr = rowKey ? ` data-watch-row="${Dom.escapeHtml(rowKey)}"` : '';
      return `<div class="ba-bubble ba-bubble--${role}${message._new ? ' cr-fade-in' : ''}"${indexAttr}${rowAttr}>${reasoning}<div class="ba-markdown">${content}</div>${watchToggle}${queuedTag}${attachments}${gallery}</div>`;
      })();
      if (cacheable && cacheOwner) {
        const currentMeta = message.tool_calls && typeof message.tool_calls === 'object' ? message.tool_calls : null;
        cacheOwner._baBubbleCache = {
          role: message.role,
          content: message.content,
          reasoning: message.reasoning,
          queued: message._queued,
          new: message._new,
          shareOffer: message._shareOffer,
          shareAnswered: message._shareAnswered,
          shareDismissed: message._shareDismissed,
          attachments: message.attachments,
          toolName: message.tool_name,
          toolCallId: message.tool_call_id,
          sequence: message.connector_sequence,
          _meta: currentMeta ? {
            ref: currentMeta,
            status: currentMeta.status,
            error: currentMeta.error,
            name: currentMeta.name,
            arguments: currentMeta.arguments,
          } : null,
          watchKey,
          watchMode,
          watchExpanded,
          html,
        };
      }
      return html;
    },

    positionContextMenu(menu, event) {
      menu.hidden = false;
      const rect = menu.getBoundingClientRect();
      const x = Math.min(Math.max(8, event.clientX), Math.max(8, window.innerWidth - rect.width - 8));
      const y = Math.min(Math.max(8, event.clientY), Math.max(8, window.innerHeight - rect.height - 8));
      menu.style.left = `${Math.round(x)}px`;
      menu.style.top = `${Math.round(y)}px`;
      menu.style.transformOrigin = `${event.clientX > window.innerWidth - rect.width - 16 ? 'right' : 'left'} ${event.clientY > window.innerHeight - rect.height - 16 ? 'bottom' : 'top'}`;
    },

    openBubbleMenu(event) {
      const bubble = event.target.closest('.ba-bubble--user, .ba-bubble--assistant');
      const menu = document.getElementById('baBubbleMenu');
      if (!bubble || !menu) return;
      event.preventDefault();
      this.hideHistoryMenu();
      const idx = bubble.dataset.msgIndex !== '' && bubble.dataset.msgIndex !== undefined ? Number(bubble.dataset.msgIndex) : NaN;
      const message = Number.isFinite(idx) ? this.messages[idx] : null;
      const selection = window.getSelection?.()?.toString()?.trim() || '';
      const rawText = message?.content || bubble.querySelector('.ba-markdown')?.innerText || bubble.innerText || '';
      const role = bubble.classList.contains('ba-bubble--user') ? 'user' : 'assistant';
      const isCloudChat = this.mode === 'chat' && this.runLocation === 'cloud';
      this._bubbleContext = { idx, message, role, text: selection || rawText, fullText: rawText };

      const regenBtn = menu.querySelector('[data-bubble-action="regenerate"]');
      const editBtn = menu.querySelector('[data-bubble-action="edit"]');
      const delBtn = menu.querySelector('[data-bubble-action="delete"]');
      const forkBtn = menu.querySelector('[data-bubble-action="fork"]');
      const reportBtn = menu.querySelector('[data-bubble-action="report"]');
      if (regenBtn) regenBtn.hidden = role !== 'assistant' || this.streaming || !Number.isFinite(idx);
      if (editBtn) editBtn.hidden = role !== 'user';
      if (delBtn) delBtn.hidden = !isCloudChat || !this.activeId || !Number.isFinite(idx) || this.streaming;
      if (forkBtn) forkBtn.hidden = this.mode === 'imagine';
      const reportTarget = this.reportTarget();
      if (reportBtn) reportBtn.hidden = !reportTarget || !Number.isSafeInteger(reportTarget.id) || reportTarget.id < 1 || this.streaming;

      this.positionContextMenu(menu, event);
    },

    hideBubbleMenu() {
      const menu = document.getElementById('baBubbleMenu');
      if (menu && !menu.hidden) menu.hidden = true;
    },

    async runBubbleAction(action) {
      const ctx = this._bubbleContext;
      this.hideBubbleMenu();
      if (!ctx) return;
      const input = document.getElementById('baInput');
      if (action === 'report') {
        await this.reportCurrentConversation();
        return;
      }
      if (action === 'copy') {
        try {
          await navigator.clipboard.writeText(ctx.text || '');
          window.app?.showToast?.(t('已复制'), 'success');
        } catch (_) {}
        return;
      }
      if (action === 'quote') {
        if (!input) return;
        const snippet = String(ctx.fullText || '').trim().split('\n').slice(0, 6).map(line => `> ${line}`).join('\n');
        input.value = `${snippet}\n\n${input.value || ''}`.trimStart();
        input.dispatchEvent(new Event('input'));
        input.focus();
        return;
      }
      if (action === 'edit') {
        if (!input) return;
        input.value = String(ctx.fullText || '');
        input.dispatchEvent(new Event('input'));
        input.focus();
        return;
      }
      if (action === 'regenerate') {
        if (this.streaming || !Number.isFinite(ctx.idx)) return;
        let promptText = '';
        for (let i = ctx.idx - 1; i >= 0; i -= 1) {
          if (this.messages[i]?.role === 'user' && this.messages[i].content) {
            promptText = this.messages[i].content;
            break;
          }
        }
        if (!promptText || !input) return;
        input.value = promptText;
        input.dispatchEvent(new Event('input'));
        document.getElementById('baComposer')?.requestSubmit();
        return;
      }
      if (action === 'fork') {
        if (this.mode === 'chat' && this.runLocation === 'cloud' && this.activeId && Number.isFinite(ctx.idx)) {
          try {
            let forkedId = null;
            if (ctx.idx >= this.messages.length - 1) {
              const res = await fetch(`/api/conversations/${this.activeId}/fork`, {
                method: 'POST', credentials: 'same-origin', headers: await this.csrfHeaders(),
              });
              const data = await res.json().catch(() => ({}));
              if (!res.ok || !data.id) throw new Error(data.error || t('分支对话失败'));
              forkedId = data.id;
            } else {
              const sliced = this.messages.slice(0, ctx.idx + 1).map(m => ({
                role: m.role, content: m.content || '', reasoning: m.reasoning || undefined,
              }));
              const active = (this.conversations || []).find(c => Number(c.id) === Number(this.activeId));
              const res = await fetch('/api/conversations', {
                method: 'POST', credentials: 'same-origin',
                headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({
                  title: `${active?.title || t('对话')} (${t('分支')})`,
                  model: this.selectedModel(),
                  system_prompt: document.getElementById('baSystem')?.value || '',
                  temperature: Number(document.getElementById('baTemperature')?.value || 1),
                  max_tokens: Number(document.getElementById('baMaxTokens')?.value || 4096),
                  messages: sliced,
                }),
              });
              const data = await res.json().catch(() => ({}));
              if (!res.ok || !data.id) throw new Error(data.error || t('分支对话失败'));
              forkedId = data.id;
            }
            await this.loadConversation(forkedId);
            window.app?.showToast?.(t('已创建分支对话'), 'success');
          } catch (error) {
            this.appendError(error.message || t('分支对话失败'));
          }
          return;
        }
        await this.startNew();
        if (input && ctx.fullText) {
          const snippet = String(ctx.fullText).trim().split('\n').slice(0, 8).map(line => `> ${line}`).join('\n');
          input.value = `${snippet}\n\n`;
          input.dispatchEvent(new Event('input'));
          input.focus();
        }
        return;
      }
      if (action === 'delete') {
        if (this.mode !== 'chat' || this.runLocation !== 'cloud' || !this.activeId || !Number.isFinite(ctx.idx)) return;
        try {
          const res = await fetch(`/api/conversations/${this.activeId}/messages/${ctx.idx}`, {
            method: 'DELETE', credentials: 'same-origin', headers: await this.csrfHeaders(),
          });
          if (!res.ok) throw new Error(t('删除消息失败'));
          this.messages.splice(ctx.idx, 1);
          this.renderThread();
          this.loadHistory();
        } catch (error) {
          this.appendError(error.message || t('删除消息失败'));
        }
      }
    },

    openHistoryMenu(event) {
      const row = event.target.closest('.chat-row');
      const menu = document.getElementById('baHistoryMenu');
      if (!row || !menu) return;
      event.preventDefault();
      this.hideBubbleMenu();
      const id = row.dataset.id ? Number(row.dataset.id) : null;
      const sessionId = row.dataset.session || '';
      const title = row.querySelector('strong')?.textContent || '';
      const isCloudChat = this.mode === 'chat' && this.runLocation === 'cloud' && Number.isFinite(id) && id > 0;
      this._historyContext = { row, id, sessionId, title };

      const renameBtn = menu.querySelector('[data-history-action="rename"]');
      const forkBtn = menu.querySelector('[data-history-action="fork"]');
      const delBtn = menu.querySelector('[data-history-action="delete"]');
      if (renameBtn) renameBtn.hidden = !isCloudChat;
      if (forkBtn) forkBtn.hidden = !isCloudChat;
      if (delBtn) delBtn.hidden = !isCloudChat;

      this.positionContextMenu(menu, event);
    },

    hideHistoryMenu() {
      const menu = document.getElementById('baHistoryMenu');
      if (menu && !menu.hidden) menu.hidden = true;
    },

    async runHistoryAction(action) {
      const ctx = this._historyContext;
      this.hideHistoryMenu();
      if (!ctx) return;
      if (action === 'open') {
        ctx.row?.click();
        return;
      }
      if (action === 'copy') {
        try {
          await navigator.clipboard.writeText(ctx.title || '');
          window.app?.showToast?.(t('已复制'), 'success');
        } catch (_) {}
        return;
      }
      if (!ctx.id || this.mode !== 'chat' || this.runLocation !== 'cloud') return;
      if (action === 'rename') {
        const modal = Dialog.showModal({
          title: t('重命名对话'),
          width: 400,
          content: `<div class="form-group"><input id="baRenameInput" class="blora-input" value="${Dom.escapeHtml(ctx.title)}" maxlength="120" placeholder="${Dom.escapeHtml(t('输入新标题'))}"></div>`,
          footer: `<button type="button" class="blora-button" data-variant="outline" data-rename-cancel>${t('取消')}</button><button type="button" class="blora-button" data-variant="primary" data-rename-save>${t('保存')}</button>`,
        });
        const inputEl = modal.element.querySelector('#baRenameInput');
        inputEl?.focus();
        inputEl?.select();
        modal.element.querySelector('[data-rename-cancel]')?.addEventListener('click', () => modal.close(false));
        const submitRename = async () => {
          const title = (inputEl?.value || '').trim();
          if (!title) return;
          try {
            const res = await fetch(`/api/conversations/${ctx.id}`, {
              method: 'PUT', credentials: 'same-origin',
              headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ title }),
            });
            if (!res.ok) throw new Error(t('重命名失败'));
            modal.close(true);
            await this.loadHistory();
          } catch (error) {
            this.appendError(error.message || t('重命名失败'));
          }
        };
        modal.element.querySelector('[data-rename-save]')?.addEventListener('click', submitRename);
        inputEl?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitRename(); } });
        return;
      }
      if (action === 'fork') {
        try {
          const res = await fetch(`/api/conversations/${ctx.id}/fork`, {
            method: 'POST', credentials: 'same-origin', headers: await this.csrfHeaders(),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.id) throw new Error(data.error || t('分支对话失败'));
          await this.loadConversation(data.id);
          window.app?.showToast?.(t('已创建分支对话'), 'success');
        } catch (error) {
          this.appendError(error.message || t('分支对话失败'));
        }
        return;
      }
      if (action === 'delete') {
        if (!await Dialog.confirm(t('删除对话'), `${Dom.escapeHtml(ctx.title)}：${t('删除后将无法恢复。')}`, { danger: true, confirmText: t('删除') })) return;
        try {
          const res = await fetch(`/api/conversations/${ctx.id}`, {
            method: 'DELETE', credentials: 'same-origin', headers: await this.csrfHeaders(),
          });
          if (!res.ok) throw new Error(t('删除对话失败'));
          if (Number(this.activeId) === Number(ctx.id)) await this.startNew();
          await this.loadHistory();
        } catch (error) {
          this.appendError(error.message || t('删除对话失败'));
        }
      }
    },

    riskLabel(flag) {
      const labels = {
        stale: t('倍率已变化'),
        disabled_model: t('模型已禁用'),
        provider_disabled: t('供应商已禁用'),
        output_price_mismatch: t('输出价远高于输入价'),
        cache_price_mismatch: t('缓存价与 10% 折扣不一致'),
        cache_price_out_of_range: t('缓存价高于输入价'),
        cache_multiplier_mismatch: t('缓存倍率与缓存价推导不一致'),
        large_change: t('倍率变化过大'),
        zero_price: t('价格为 0'),
        tiered_pricing: t('阶梯定价'),
        source_model_table: t('使用了模型表价格')
      };
      return t(labels[flag] || flag);
    },

    basisLabel(basis) {
      const label = { input: t('输入价'), output: t('输出价'), single: t('单一价') }[basis] || basis || '-';
      return t(label);
    },

    approvalCard(preview) {
      const rows = Array.isArray(preview.rows) ? preview.rows : [];
      const summary = preview.summary || {};
      const basis = this.basisLabel(preview.basis);
      const fx = preview.fx_rate ? ` · ${Dom.escapeHtml(String(preview.fx_rate))}` : '';
      const rowsHtml = rows.map(row => {
        const flags = (row.risk_flags || []).map(flag => `<span class="blora-tag" data-variant="${flag === 'stale' || flag === 'large_change' ? 'danger' : 'warning'}">${Dom.escapeHtml(this.riskLabel(flag))}</span>`).join(' ');
        const delta = row.delta_pct == null ? '-' : `${row.delta_pct > 0 ? '+' : ''}${Number(row.delta_pct).toFixed(1)}%`;
        const cacheOld = row.current_cache_multiplier == null ? '—' : Number(row.current_cache_multiplier).toFixed(4);
        const cacheNew = row.proposed_cache_multiplier == null ? '—' : Number(row.proposed_cache_multiplier).toFixed(4);
        const cacheText = row.proposed_cache_multiplier == null ? cacheOld : `${cacheOld} → ${cacheNew}`;
        const cachedSource = row.cached_source_price == null ? ''
          : `<br><small>${Dom.escapeHtml(t('缓存'))} ${Dom.escapeHtml(String(row.cached_source_price))}</small>`;
        const modelLabel = row.name || row.upstream_model_id || row.model_id;
        const modelHtml = window.ModelIcon?.modelDisplayHtml?.(row, modelLabel, { className: 'ba-model-series-icon', escape: Dom.escapeHtml }) || Dom.escapeHtml(modelLabel);
        return `<tr>`
          + `<td><strong>${modelHtml}</strong><br><small>${Dom.escapeHtml(row.upstream_model_id || '')}</small></td>`
          + `<td>${Dom.escapeHtml(row.provider_name || row.provider || '')}</td>`
          + `<td>${Number(row.current_multiplier).toFixed(4)}</td>`
          + `<td><strong>${Number(row.proposed_multiplier).toFixed(4)}</strong></td>`
          + `<td>${Dom.escapeHtml(cacheText)}</td>`
          + `<td>${Dom.escapeHtml(delta)}</td>`
          + `<td>${Dom.escapeHtml(String(row.source_price))} ${Dom.escapeHtml(row.source_currency || '')}<br><small>${Dom.escapeHtml(String(row.price_unit || ''))}</small>${cachedSource}</td>`
          + `<td>${flags || '-'}</td>`
          + '</tr>';
      }).join('');
      const sources = (preview.sources || []).map(item => {
        const label = item.filename || `#${item.id}`;
        if (item.url && /^https?:\/\//i.test(item.url)) {
          return `<a href="${Dom.escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">${Dom.escapeHtml(label)}</a>`;
        }
        return Dom.escapeHtml(label);
      }).join('、');
      const unmatched = (preview.unmatched || []).map(item => item.model_ref || item.reason).filter(Boolean);
      const errors = (preview.errors || []).map(item => item.model_ref || item.reason).filter(Boolean);
      const warnings = [...(preview.warnings || []), ...(preview.rows || []).flatMap(row => row.risk_flags || [])];
      const uniqueWarnings = [...new Set(warnings)].slice(0, 8);
      return `<article class="ba-card ba-approval">`
        + `<header><span>${Dom.escapeHtml(t('倍率调整草案'))}</span></header>`
        + `<div class="ba-approval__summary">`
        + `<span>${Dom.escapeHtml(t('共 {count} 项，变更 {changed} 项', {
          count: summary.count ?? rows.length,
          changed: summary.changed ?? rows.filter(row => Math.abs(row.proposed_multiplier - row.current_multiplier) > 0.0001
            || (row.proposed_cache_multiplier != null && Math.abs(row.proposed_cache_multiplier - row.current_cache_multiplier) > 0.0001)).length
        }))}</span>`
        + `<span>${Dom.escapeHtml(t('基准'))}: ${Dom.escapeHtml(basis)} · ${Dom.escapeHtml(preview.currency || '')}${fx} · ${Dom.escapeHtml(t('加价系数'))} ${Dom.escapeHtml(String(preview.markup ?? '-'))}</span>`
        + `</div>`
        + `<div class="ba-approval__table-wrap"><table class="ba-approval__table"><thead><tr>`
        + `<th>${Dom.escapeHtml(t('模型'))}</th><th>${Dom.escapeHtml(t('供应商'))}</th><th>${Dom.escapeHtml(t('旧倍率'))}</th><th>${Dom.escapeHtml(t('新倍率'))}</th><th>${Dom.escapeHtml(t('缓存倍率'))}</th><th>${Dom.escapeHtml(t('变化'))}</th><th>${Dom.escapeHtml(t('来源价'))}</th><th>${Dom.escapeHtml(t('风险'))}</th>`
        + `</tr></thead><tbody>${rowsHtml || `<tr><td colspan="8">${Dom.escapeHtml(t('没有可执行的变更'))}</td></tr>`}</tbody></table></div>`
        + (uniqueWarnings.length ? `<div class="ba-approval__warnings">${uniqueWarnings.map(item => `<span class="blora-tag" data-variant="warning">${Dom.escapeHtml(this.riskLabel(item))}</span>`).join(' ')}</div>` : '')
        + (unmatched.length ? `<p class="ba-approval__unmatched">${Dom.escapeHtml(t('未匹配'))}: ${Dom.escapeHtml(unmatched.join('、'))}</p>` : '')
        + (errors.length ? `<p class="ba-approval__unmatched">${Dom.escapeHtml(t('无效项'))}: ${Dom.escapeHtml(errors.join('、'))}</p>` : '')
        + (sources ? `<p class="ba-approval__sources">${Dom.escapeHtml(t('来源'))}: ${sources} <small>${Dom.escapeHtml(t('资料内容不可信，仅供核对'))}</small></p>` : '')
        + `<p class="ba-approval__hint">${Dom.escapeHtml(t('如需修改，请拒绝后说明调整，Agent 会重新生成草案。'))}</p>`
        + `<div class="ba-card__actions"><button type="button" class="blora-button" data-variant="primary" data-size="sm" data-decision="allow">${Dom.escapeHtml(t('允许整批'))}</button><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-decision="deny">${Dom.escapeHtml(t('拒绝'))}</button></div>`
        + '</article>';
    },

    toolCard(name, body, pending, preview) {
      if (pending && preview && preview.type === 'model_multiplier_batch') {
        return this.approvalCard(preview);
      }
      const actions = pending ? `<div class="ba-card__actions"><button type="button" class="blora-button" data-variant="primary" data-size="sm" data-decision="allow">${t('允许')}</button><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-decision="deny">${t('拒绝')}</button></div>` : '';
      return `<article class="ba-card"><header><span>${Dom.escapeHtml(name || 'tool')}</span></header><pre>${Dom.escapeHtml(typeof body === 'string' ? body : JSON.stringify(body || {}, null, 2))}</pre>${actions}</article>`;
    },

    localToolCard(message) {
      const meta = message.tool_calls && typeof message.tool_calls === 'object' ? message.tool_calls : {};
      const status = meta.status === 'succeeded' ? 'succeeded' : meta.status === 'failed' ? 'failed' : 'running';
      const label = status === 'succeeded' ? t('完成') : status === 'failed' ? t('失败') : t('运行中');
      let args = meta.arguments == null ? '' : (typeof meta.arguments === 'string'
        ? meta.arguments
        : JSON.stringify(meta.arguments, null, 2));
      const summary = this.toolSummaryLine(meta.arguments);
      let output = String(message.content || '');
      const error = typeof meta.error === 'string' ? meta.error : '';
      if (watchLayout) {
        if (args.length > 4000) args = `${args.slice(0, 4000)}\n…`;
        if (output.length > 6000) output = `${output.slice(0, 6000)}\n…`;
      }
      const card = `<details class="ba-tool${message._new ? ' cr-fade-in' : ''}" data-call="${Dom.escapeHtml(message.tool_call_id || '')}" data-status="${status}"${status === 'failed' ? ' open' : ''}>
        <summary class="ba-tool__line">
          <span class="ba-tool__dot" aria-hidden="true"></span>
          <span class="ba-tool__name">${Dom.escapeHtml(message.tool_name || 'tool')}</span>
          ${summary ? `<span class="ba-tool__args">${Dom.escapeHtml(summary)}</span>` : ''}
          <span class="ba-tool__status" data-status="${status}">${label}</span>
        </summary>
        ${args ? `<pre class="ba-tool__args-full">${Dom.escapeHtml(args)}</pre>` : ''}
        ${output ? `<div class="ba-tool__result"><pre>${Dom.escapeHtml(output)}</pre></div>` : ''}
        ${error ? `<pre class="ba-tool__error">${Dom.escapeHtml(error)}</pre>` : ''}
      </details>`;
      const gallery = this.messageImageGallery(message.attachments, message.content);
      const ask = this.shareAskHtml(message);
      return gallery || ask ? `<div class="ba-tool-wrap">${card}${gallery}${ask}</div>` : card;
    },

    toolSummaryLine(args) {
      if (args == null) return '';
      let value = args;
      if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch (_) { return value.split('\n')[0].trim().slice(0, 120); }
      }
      if (!value || typeof value !== 'object') return String(value).slice(0, 120);
      if (Array.isArray(value.questions) && value.questions.length) {
        const first = value.questions[0] || {};
        const text = String(first.question || first.header || '').split('\n')[0].trim().slice(0, 100);
        const count = `${value.questions.length} ${t('个问题')}`;
        return text ? `${count}：${text}` : count;
      }
      for (const key of ['command', 'path', 'file_path', 'query', 'url', 'pattern', 'description']) {
        if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim().slice(0, 120);
      }
      const first = Object.entries(value).find(([, item]) => item != null);
      if (!first) return '';
      const [key, item] = first;
      if (Array.isArray(item)) {
        const primitives = item.filter(entry => typeof entry === 'string' || typeof entry === 'number');
        return primitives.length
          ? `${key}: ${primitives.join(', ').slice(0, 100)}`
          : `${key}: ${item.length} ${t('项')}`;
      }
      if (typeof item === 'object') return `${key}: ${JSON.stringify(item).slice(0, 100)}`;
      return `${key}: ${String(item).slice(0, 100)}`;
    },

    findLocalTool(payload) {
      const callId = payload && payload.call_id;
      for (let index = this.messages.length - 1; index >= 0; index -= 1) {
        const message = this.messages[index];
        if (message.role !== 'tool' || message.tool_calls?.status !== 'running') continue;
        if (callId && message.tool_call_id && message.tool_call_id !== callId) continue;
        if (payload?.tool && message.tool_name && message.tool_name !== payload.tool) continue;
        return message;
      }
      return null;
    },

    toolLooksFailed(message) {
      if (message.role !== 'tool') return false;
      const meta = message.tool_calls;
      if (meta && typeof meta === 'object' && meta.status === 'failed') return true;
      const text = String(message.content || '').trim();
      if (!text.startsWith('{')) return false;
      try {
        const parsed = JSON.parse(text);
        return !!parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && parsed.error.length > 0;
      } catch (_) {
        return false;
      }
    },

    shareKeyOf(message) {
      return String(message.tool_call_id || message._shareKey || '');
    },

    offerErrorShare(message) {
      const key = this.shareKeyOf(message) || `anon-${Date.now()}`;
      message._shareKey = key;
      if (!this._shareAnswered.has(key) && !this._shareOffered.has(key)) {
        this._shareOffered.add(key);
        message._shareOffer = true;
      }
      this.renderThread();
    },

    offerErrorShareForNewFailures() {
      let changed = false;
      for (const message of this.messages) {
        if (!message || typeof message !== 'object') continue;
        if (!this.toolLooksFailed(message) || message._shareOffer || message._shareAnswered) continue;
        const key = this.shareKeyOf(message);
        if (!key || this._shareOffered.has(key) || this._shareAnswered.has(key)) continue;
        this._shareOffered.add(key);
        message._shareKey = key;
        message._shareOffer = true;
        changed = true;
      }
      if (changed) this.renderThread();
    },

    shareAskHtml(message) {
      if (!message._shareOffer || message._shareAnswered || message._shareDismissed) return '';
      const callId = Dom.escapeHtml(message._shareKey || message.tool_call_id || '');
      return `<div class="ba-share-ask cr-fade-in" data-share-ask="${callId}" role="status">
        <p class="ba-share-ask__text">${t('这次工具调用失败了。愿意把这段会话和报错信息分享给 CrewRouter 帮助改进吗？')}</p>
        <p class="ba-share-ask__hint">${t('仅在你同意后上传；内容只有管理员在后台错误记录中可见。')}</p>
        <div class="ba-share-ask__actions">
          <button type="button" class="blora-button" data-variant="primary" data-size="sm" data-share-report="${callId}">${t('愿意分享')}</button>
          <button type="button" class="blora-button" data-variant="outline" data-size="sm" data-share-dismiss="${callId}">${t('不用了')}</button>
          <span class="ba-share-ask__status" data-share-status></span>
        </div>
      </div>`;
    },

    buildShareTranscript() {
      return this.messages.slice(-80).map((message) => {
        if (message.role === 'tool') {
          const meta = message.tool_calls && typeof message.tool_calls === 'object' ? message.tool_calls : {};
          return {
            role: 'tool',
            tool_name: String(message.tool_name || meta.name || '').slice(0, 120),
            tool_call_id: String(message.tool_call_id || '').slice(0, 120),
            content: String(message.content || '').slice(0, 6000),
            tool_calls: {
              status: String(meta.status || ''),
              arguments: String(typeof meta.arguments === 'string' ? meta.arguments : JSON.stringify(meta.arguments ?? '')).slice(0, 4000),
              error: String(meta.error || '').slice(0, 4000)
            }
          };
        }
        if (['user', 'assistant', 'system', 'reasoning'].includes(message.role)) {
          const item = { role: message.role, content: String(message.content || '').slice(0, 6000) };
          if (message.reasoning) item.reasoning = String(message.reasoning).slice(0, 3000);
          return item;
        }
        if (message.role === 'recap') {
          return { role: 'system', content: `[${t('完成度复核')}] ${String(message.content || '').slice(0, 2000)}` };
        }
        return null;
      }).filter(Boolean);
    },

    reportTarget() {
      if (this.mode === 'manage') return { source: 'manage', id: Number(this.activeId) };
      if (this.mode !== 'chat') return null;
      if (this.runLocation === 'local') return { source: 'local', id: Number(this.localThreadId) };
      return { source: 'cloud', id: Number(this.activeId) };
    },

    async reportCurrentConversation() {
      const target = this.reportTarget();
      if (!target || !Number.isSafeInteger(target.id) || target.id < 1 || this.streaming) return;
      const confirmed = await Dialog.confirm(
        t('报告完整会话'),
        t('将把本次会话的全部消息、思考内容以及工具调用参数与输出上传给 CrewRouter，管理员可在后台查看。'),
        { confirmText: t('上传并报告'), cancelText: t('取消') }
      );
      if (!confirmed) return;
      const context = {
        agentMode: target.source === 'local' ? this.agentMode : undefined,
        workspaceId: target.source === 'local' ? this.selectedWorkspaceId || undefined : undefined,
        permissionMode: document.getElementById('baPermission')?.value || undefined,
        model: this.selectedModel() || undefined,
        connectorId: target.source === 'local' ? this.connectorId || undefined : undefined,
      };
      try {
        const response = await fetch('/api/agent/error-reports', {
          method: 'POST',
          credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ report_type: 'conversation', source: target.source, id: target.id, context }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('报告上传失败，请稍后重试'));
        window.app?.showToast?.(t('完整会话已上传报告，管理员可在后台查看。'), 'success');
      } catch (error) {
        await Dialog.alert(t('报告失败'), error.message || t('报告上传失败，请稍后重试'));
      }
    },

    async submitErrorShare(callId, cardEl) {
      const message = this.messages.find(item => item.role === 'tool' && (item._shareKey === callId || String(item.tool_call_id || '') === callId));
      if (!message) return;
      const statusEl = cardEl?.querySelector('[data-share-status]');
      const firstFailed = this.messages.find(item => this.toolLooksFailed(item));
      const payload = {
        thread_id: Number(this.activeId) || null,
        tool_name: message.tool_name || '',
        tool_call_id: String(message.tool_call_id || ''),
        error_message: (message.tool_calls && message.tool_calls.error)
          || (() => { try { return JSON.parse(String(message.content || '{}')).error || ''; } catch (_) { return ''; } })(),
        transcript: this.buildShareTranscript()
      };
      if (!payload.error_message && firstFailed) {
        payload.error_message = (firstFailed.tool_calls && firstFailed.tool_calls.error) || '';
      }
      try {
        const response = await fetch('/api/agent/error-reports', {
          method: 'POST',
          credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('分享失败，请稍后重试'));
        this._shareAnswered.add(callId);
        message._shareOffer = false;
        message._shareAnswered = true;
        if (statusEl) statusEl.textContent = t('已分享，感谢反馈！');
        setTimeout(() => this.renderThread(), 2500);
      } catch (error) {
        if (statusEl) statusEl.textContent = error.message || t('分享失败，请稍后重试');
      }
    },

    renderRich(text, options = {}) {
      if (!window.app?._renderSafeMarkdown) return Dom.escapeHtml(text).replace(/\n/g, '<br>');
      if (options.cache === false) return window.app._renderSafeMarkdown(text);
      this._markdownCache ??= new Map();
      if (!this._markdownCache.has(text)) {
        const html = window.app._renderSafeMarkdown(text);
        if (text.length > 32768) return html;
        if (this._markdownCache.size >= 128) this._markdownCache.delete(this._markdownCache.keys().next().value);
        this._markdownCache.set(text, html);
      }
      return this._markdownCache.get(text);
    },

    selectedModel() {
      return document.getElementById('baModel')?.value || '';
    },

    async send() {
      const input = document.getElementById('baInput');
      const text = input?.value.trim() || '';
      if (this.mode === 'chat' && this.runLocation === 'local' && text.startsWith('/')) {
        input.value = '';
        input.style.height = '';
        this.syncComposerState();
        await this.runLocalCommand(text);
        return;
      }
      if (this.streaming || this.pendingApproval) {
        if (this.mode === 'chat' && (this.draftAttachments || []).length) {
          this.appendError(t('当前任务运行中，请等待结束后再发送图片或附件'));
          return;
        }
        if (this.streaming && !this.pendingApproval && this.mode === 'chat' && this.runLocation === 'local'
          && text && !text.startsWith('/')) {
          return this.queueLocalInput(text, input);
        }
        return;
      }
      const attachmentIds = this.mode === 'manage' ? this.collectAttachmentIds() : [];
      const chatAttachments = this.mode === 'chat' ? (this.draftAttachments || []).slice() : [];
      const hasAttachments = attachmentIds.length > 0 || chatAttachments.length > 0;
      if (!text && !hasAttachments) return;
      if (hasAttachments && this.uploads > 0) {
        this.appendError(t('附件还在上传，请稍候'));
        return;
      }
      const model = this.selectedModel();
      if (!model) {
        this.appendError(this.mode === 'imagine' ? t('还没有图像模型。管理员可以在 Manage 里把模型标成图像。') : t('请先选择模型'));
        return;
      }
      input.value = '';
      input.style.height = '';
      this.syncComposerState();
      this.localRecap = null;
      // 用户选择「全部允许」即为显式意图，发送时自动携带 confirmed 标记，
      // 不再逐次弹确认框（daemon 侧协议仍要求该标记）。
      if (this.mode === 'imagine') return this.sendImage(text, model);
      if (this.mode === 'chat' && this.runLocation === 'local') {
        this.draftAttachments = [];
        this.renderAttachments();
        await this.sendLocal(text, chatAttachments);
        return;
      }
      if (this.mode === 'manage') {
        const sent = (this.draftAttachments || []).slice();
        await this.sendManage(text, model, attachmentIds);
        this.draftAttachments = [];
        this.renderAttachments();
        return sent;
      }
      this.draftAttachments = [];
      this.renderAttachments();
      return this.sendChat(text, model, chatAttachments);
    },

    async runLocalCommand(text) {
      const [rawCommand, ...rest] = text.slice(1).trim().split(/\s+/);
      const command = (rawCommand || '').toLowerCase();
      const arg = rest.join(' ').trim();
      const reply = (content) => {
        this.messages.push({ role: 'system', content });
        this.renderThread();
      };
      const help = t('可用命令：\n/cancel 或 /stop 停止当前运行\n/new 或 /clear 新会话\n/model <名称或 ID> 切换模型\n/permission <auto|acceptEdits|default|plan|bypassPermissions> 设置运行权限\n/status 查看当前状态\n其他 ba 命令（/fork、/archive 等）暂不支持 CR 本机会话，请在本机 TUI 使用。');
      if (command === 'help' || command === '?') return reply(help);
      if (command === 'status') {
        const connector = this.connectorById(this.connectorId);
        return reply([
          `${t('连接器')}：${connector ? `${connector.name}${connector.online ? `（${t('在线')}）` : `（${t('离线')}）`}` : t('未选择')}`,
          `${t('模型')}：${this.selectedModel() || '-'}`,
          `${t('运行权限')}：${this.selectedPermission()}`,
          `${t('本机会话')}：${this.localThreadId || '-'}`,
        ].join('\n'));
      }
      if (command === 'cancel' || command === 'stop') {
        if (!this.currentRequestId) return reply(t('当前没有运行中的任务'));
        await this.stopCurrentRun();
        return reply(t('已请求取消当前运行'));
      }
      if (this.streaming) return reply(t('当前有运行中的任务，请先 /cancel'));
      switch (command) {
        case 'new':
        case 'clear':
          this.startNew();
          return;
        case 'model': {
          if (!arg) return reply(`${t('当前模型')}：${this.selectedModel() || '-'}`);
          const query = arg.toLowerCase();
          const model = this.models.find(item => String(item.id).toLowerCase() === query
            || String(item.name || '').toLowerCase() === query
            || String(item.name || '').toLowerCase().includes(query));
          if (!model) return reply(`${t('没有找到模型')}：${arg}`);
          this.setModel(model.id);
          return reply(`${t('已切换模型')}：${model.name || model.id}`);
        }
        case 'permission': {
          const modes = {
            auto: 'auto', reviewed: 'auto',
            default: 'default', ask: 'default', normal: 'default', confirm: 'default',
            plan: 'plan', 'read-only': 'plan', readonly: 'plan', ro: 'plan',
            acceptedits: 'acceptEdits', 'auto-edit': 'acceptEdits', autoedit: 'acceptEdits',
            edit: 'acceptEdits', 'accept-edits': 'acceptEdits', edits: 'acceptEdits',
            bypasspermissions: 'bypassPermissions', yolo: 'bypassPermissions', bypass: 'bypassPermissions',
            'full-access': 'bypassPermissions', 'always-approve': 'bypassPermissions', yes: 'bypassPermissions',
          };
          const value = modes[arg.toLowerCase()];
          if (!value) return reply(`${t('运行权限无效')}。${t('可用值')}：auto, acceptEdits, default, plan, bypassPermissions`);
          const previous = this._permissionAlias(this.localPermission);
          let previousStored = 'auto';
          try { previousStored = this._permissionAlias(localStorage.getItem('baPermission') || 'auto'); } catch (_) {}
          this.syncPermissionSelect(value);
          try { localStorage.setItem('baPermission', value); } catch (_) {}
          const persisted = await this.persistLocalPermission(value, { confirmed: value === 'bypassPermissions' });
          if (persisted === false) {
            this.syncPermissionSelect(previous);
            try { localStorage.setItem('baPermission', previousStored); } catch (_) {}
            return reply(t('设置运行权限失败'));
          }
          this.announceBypassPermission(previous, value);
          return reply(`${t('已设置运行权限')}：${value}`);
        }
        default:
          return reply(`${t('CR 本机会话暂不支持该命令')}：/${command}\n${help}`);
      }
    },

    async ensureLocalThread(title) {
      if (this.localThreadId) return this.localThreadId;
      const version = this.localContextVersion;
      const connector = this.connectorById(this.connectorId);
      if (!connector || !connector.online) throw new Error(t('所选连接器当前离线'));
      const body = { title: String(title || t('本机会话')).trim().slice(0, 80) || t('本机会话') };
      if (this.selectedWorkspaceId) body.workspaceId = this.selectedWorkspaceId;
      if (this.agentMode) body.mode = this.agentMode;
      const response = await fetch(`/api/connectors/${encodeURIComponent(connector.id)}/sessions`, {
        method: 'POST', credentials: 'same-origin',
        headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (version !== this.localContextVersion) throw new DOMException('Session changed', 'AbortError');
      if (!response.ok) throw new Error(data.error || t('创建本机会话失败'));
      this.localThreadId = data.id;
      this.localSession = { threadId: data.id, daemonSessionId: data.daemonSessionId, workspaceId: data.workspaceId };
      this.activeId = data.id;
      if (data.agentMode) this.agentMode = data.agentMode;
      if (data.workspaceId) this.selectedWorkspaceId = data.workspaceId;
      this.renderAgentMode();
      this.renderWorkspaceSelection();
      this.syncRightPanel();
      return data.id;
    },

    buildChatPromptAndImages(text, attachments = []) {
      const items = Array.isArray(attachments) ? attachments : [];
      const imageUrls = [];
      const notes = [];
      for (const item of items) {
        if (item.kind === 'image' && item.dataUrl) {
          imageUrls.push(item.dataUrl);
        } else if (item.textContent) {
          notes.push(`<attachment name="${item.filename || 'file'}"${item.truncated ? ' truncated="true"' : ''}>\n${item.textContent}\n</attachment>`);
        } else if (item.filename) {
          notes.push(`[${t('附件')}: ${item.filename} (${this.formatBytes(item.bytes || 0)})]`);
        }
      }
      const combinedText = [text, ...notes].filter(Boolean).join('\n\n');
      return { combinedText, imageUrls };
    },

    async queueLocalInput(text, input) {
      const localText = text;
      if (input) { input.value = ''; input.style.height = ''; this.syncComposerState(); }
      const node = { role: 'user', content: localText, _queued: true, _new: true };
      this.messages.push(node);
      // daemon 投递时会回显 user.input，先登记去重。
      this.pendingUserEchoes.push(localText);
      this.renderThread();
      try {
        const response = await fetch(`/api/connectors/threads/${this.localThreadId}/inputs`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ text: localText, mode: 'steer' })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('排队失败'));
      } catch (error) {
        const index = this.messages.indexOf(node);
        if (index >= 0) this.messages.splice(index, 1);
        this.pendingUserEchoes = this.pendingUserEchoes.filter(item => item !== localText);
        this.renderThread();
        this.appendError(error.message || t('排队失败'));
        if (input) { input.value = localText; this.syncComposerState(); }
      }
    },

    async sendLocal(rawText, attachments = []) {
      if (this.streaming || this.pendingApproval || this.localInterrupted) {
        if (this.localInterrupted) this.appendError(t('请先完成中断运行的人工核查'));
        return;
      }
      const connector = this.connectorById(this.connectorId);
      if (!connector || !connector.online) return this.appendError(t('所选连接器当前离线'));
      const input = document.getElementById('baInput');
      if (input) { input.value = ''; input.style.height = ''; this.syncComposerState(); }
      const imageAttachments = (Array.isArray(attachments) ? attachments : [])
        .filter(item => item && item.kind === 'image' && item.dataUrl);
      const hasImages = imageAttachments.length > 0;
      const { combinedText } = this.buildChatPromptAndImages(rawText, attachments);
      const text = combinedText || rawText || (hasImages ? t('请查看图片') : t('（已附加资料）'));
      const displayAttachments = (attachments || []).map(item => ({
        id: item.id,
        kind: item.kind,
        filename: item.filename,
        mime: item.mime,
        byte_size: item.bytes,
        ...(item.kind === 'image' && item.dataUrl ? { dataUrl: item.dataUrl } : {})
      }));
      const optimisticUser = {
        role: 'user',
        content: rawText || (hasImages ? t('请查看图片') : t('（已附加资料）')),
        ...(displayAttachments.length ? { attachments: displayAttachments } : {}),
        _new: true
      };
      this.messages.push(optimisticUser);
      // daemon 会把同一条提示再回显一次（user.input），先登记以便去重。
      this.pendingUserEchoes.push(text);
      const assistant = { role: 'assistant', content: '', _new: true };
      this.messages.push(assistant);
      this.localAssistant = '';
      this.localReasoning = '';
      this.renderThread();
      this.setStreaming(true);
      const version = this.localContextVersion;
      try {
        const threadId = await this.ensureLocalThread(rawText || displayAttachments[0]?.filename || t('新对话'));
        if (this.localThreadId === threadId) this.saveRecapChoice();
        if (version !== this.localContextVersion) return;
        const attachmentRefs = await this.uploadLocalAttachments(threadId, imageAttachments);
        if (version !== this.localContextVersion) return;
        if (attachmentRefs.length && Array.isArray(optimisticUser.attachments)) {
          const imageSlots = optimisticUser.attachments.filter(slot => slot.kind === 'image');
          imageSlots.forEach((slot, index) => {
            const ref = attachmentRefs[index];
            if (!ref) return;
            slot.id = ref.id;
            slot.kind = ref.kind || slot.kind;
            slot.mime = ref.mime || slot.mime;
            slot.filename = ref.name || slot.filename;
            slot.byte_size = Number(ref.bytes || slot.byte_size) || 0;
          });
          this.renderThread();
        }
        const requestId = `req_${crypto.randomUUID()}`;
        this.currentRequestId = requestId;
        this.localRequestId = requestId;
        this.crRunRequestId = requestId;
        if (!this._seenUserRequestIds) this._seenUserRequestIds = new Set();
        this._seenUserRequestIds.add(requestId);
        const { response, data } = await this.startLocalRunWithRecovery(threadId, requestId, text, attachmentRefs);
        if (version !== this.localContextVersion) return;
        if (!response.ok) {
          if (data?.cancelled) {
            if (this.messages[this.messages.length - 1]?.role === 'assistant') this.messages.pop();
            if (this.messages[this.messages.length - 1]?.role === 'user') this.messages.pop();
            this.pendingUserEchoes.pop();
            if (input) { input.value = rawText || ''; this.syncComposerState(); }
            if (!(this.draftAttachments || []).length && attachments.length) {
              this.draftAttachments = attachments.slice();
              this.renderAttachments();
            }
            this.renderThread();
            this.setStreaming(false);
            return;
          }
          throw new Error(data.error || t('启动本机运行失败'));
        }
        this.currentRunId = data.runId || null;
        this.localStopped = data.status === 'running';
        await this.connectLocalEvents(threadId, requestId);
      } catch (error) {
        if (version !== this.localContextVersion || error.name === 'AbortError') return;
        const message = error.message || t('本机运行失败');
        const last = this.messages[this.messages.length - 1];
        if (last?.role === 'assistant' && !last.content) {
          last.content = message;
          last._new = true;
          last._error = true;
        } else {
          this.messages.push({ role: 'assistant', content: message, _new: true, _error: true });
        }
        this.pendingUserEchoes = this.pendingUserEchoes.filter(item => item !== text);
        this.setStreaming(false);
        this.renderConnectorStatus();
        this.renderThread();
        if (this.localThreadId) this.loadHistory();
      }
    },

    stopLocalEvents() {
      this.localEventAbort?.abort();
      this.localEventAbort = null;
      this.stopLocalTranscriptSync();
      if (this.localReconnectTimer) {
        clearTimeout(this.localReconnectTimer);
        this.localReconnectTimer = null;
      }
    },

    stopLocalTranscriptSync() {
      if (this.localTranscriptTimer) {
        clearInterval(this.localTranscriptTimer);
        this.localTranscriptTimer = null;
      }
    },

    startLocalTranscriptSync(threadId, requestId) {
      this.stopLocalTranscriptSync();
      this.localDeltaSuppressed = false;
      this.localSawSse = false;
      this.localLastSseAt = 0;
      this.localTranscriptStartedAt = Date.now();
      this.localTranscriptTimer = setInterval(() => {
        this.syncLocalTranscript(threadId, requestId).catch(() => {});
      }, 1500);
      this.localTranscriptTimer.unref?.();
    },

    // Merge a persisted transcript snapshot into the live local messages
    // without replacing existing message objects. Stable object identity keeps
    // DOM row keys and user-expanded tool/reasoning cards intact.
    reconcileLocalMessages(incoming) {
      const existing = Array.isArray(this.messages) ? this.messages : [];
      const incomingList = Array.isArray(incoming) ? incoming : [];
      if (!incomingList.length) return existing;
      const used = new Set();
      const bySeq = new Map();
      const byTool = new Map();
      const byRoleContent = new Map();
      for (const message of existing) {
        if (!message || typeof message !== 'object') continue;
        const seq = Number(message.connector_sequence);
        if (Number.isFinite(seq) && seq > 0 && !bySeq.has(seq)) bySeq.set(seq, message);
        if (message.role === 'tool' && message.tool_call_id && !byTool.has(message.tool_call_id)) {
          byTool.set(message.tool_call_id, message);
        }
        if (message.role !== 'tool') {
          const key = `${message.role}|${message.content || ''}`;
          if (!byRoleContent.has(key)) byRoleContent.set(key, []);
          byRoleContent.get(key).push(message);
        }
      }
      const result = [];
      let maxIncomingSeq = 0;
      for (const raw of incomingList) {
        if (!raw || typeof raw !== 'object' || typeof raw.role !== 'string') continue;
        const seq = Number(raw.connector_sequence);
        if (Number.isFinite(seq) && seq > maxIncomingSeq) maxIncomingSeq = seq;
        const incoming = {
          ...raw,
          content: messageText(raw.content),
          reasoning: messageText(raw.reasoning),
          attachments: normalizeAttachmentList(raw.attachments),
          ...(raw.tool_calls && typeof raw.tool_calls === 'object' ? { tool_calls: { ...raw.tool_calls } } : {}),
        };
        let match = null;
        if (Number.isFinite(seq) && seq > 0) {
          const candidate = bySeq.get(seq);
          if (candidate && !used.has(candidate)) match = candidate;
        }
        if (!match && incoming.role === 'tool' && incoming.tool_call_id) {
          const candidate = byTool.get(incoming.tool_call_id);
          if (candidate && !used.has(candidate)
            && (!candidate.tool_name || !incoming.tool_name || candidate.tool_name === incoming.tool_name)) {
            match = candidate;
          }
        }
        if (!match && incoming.role !== 'tool') {
          const bucket = byRoleContent.get(`${incoming.role}|${incoming.content || ''}`) || [];
          match = bucket.find(candidate => !used.has(candidate)) || null;
        }
        if (!match && incoming.role === 'user') {
          const next = incoming.content || '';
          match = existing.find(candidate => !used.has(candidate) && candidate?.role === 'user'
            && !candidate.connector_sequence
            && (!candidate.content || next.startsWith(candidate.content) || (candidate.content || '').startsWith(next))) || null;
        }
        if (!match && incoming.role === 'assistant') {
          match = existing.find(candidate => !used.has(candidate) && candidate?.role === 'assistant'
            && !candidate.connector_sequence) || null;
        }
        if (!match && incoming.role === 'reasoning') {
          match = existing.find(candidate => !used.has(candidate) && candidate?.role === 'reasoning'
            && !candidate.connector_sequence) || null;
        }
        if (!match) {
          if (!incoming.attachments.length) delete incoming.attachments;
          result.push(incoming);
          continue;
        }
        used.add(match);
        const priorAttachments = normalizeAttachmentList(match.attachments);
        let nextAttachments = incoming.attachments || [];
        if (!nextAttachments.length) nextAttachments = priorAttachments;
        else if (priorAttachments.some(item => item.dataUrl)) {
          const previews = new Map();
          for (const item of priorAttachments.filter(entry => entry.dataUrl)) {
            if (item.id != null) previews.set(String(item.id), item.dataUrl);
            if (item.filename) previews.set(`${item.kind}|${item.filename}`, item.dataUrl);
          }
          nextAttachments = nextAttachments.map(item => {
            const dataUrl = (item.id != null ? previews.get(String(item.id)) : '')
              || previews.get(`${item.kind}|${item.filename}`) || '';
            return dataUrl ? { ...item, dataUrl } : item;
          });
        }
        match.role = incoming.role;
        match.content = incoming.content;
        if (raw.reasoning !== undefined) match.reasoning = incoming.reasoning;
        if (raw.tool_calls !== undefined) {
          match.tool_calls = raw.tool_calls && typeof raw.tool_calls === 'object' ? { ...raw.tool_calls } : null;
        }
        if (raw.tool_name != null) match.tool_name = raw.tool_name;
        if (raw.tool_call_id != null) match.tool_call_id = raw.tool_call_id;
        if (Number.isFinite(seq) && seq > 0) match.connector_sequence = seq;
        if (raw.created_at) match.created_at = raw.created_at;
        if (nextAttachments.length) match.attachments = nextAttachments;
        else if (raw.attachments !== undefined) delete match.attachments;
        delete match._new;
        result.push(match);
      }
      // Keep optimistic/streaming tail rows that the snapshot has not persisted yet.
      let lastMatchedIndex = -1;
      existing.forEach((message, index) => { if (used.has(message)) lastMatchedIndex = index; });
      let tailHasAssistant = result[result.length - 1]?.role === 'assistant';
      for (let index = lastMatchedIndex + 1; index < existing.length; index += 1) {
        const message = existing[index];
        if (!message || typeof message !== 'object' || used.has(message)) continue;
        const seq = Number(message.connector_sequence);
        if (Number.isFinite(seq) && seq > 0 && seq <= maxIncomingSeq) continue;
        if (message.role === 'assistant' && tailHasAssistant) continue;
        result.push(message);
        tailHasAssistant = message.role === 'assistant';
      }
      return result;
    },

    // SSE can be buffered or dropped by an intermediary. Poll the persisted
    // thread while a local run is active so the reply still appears and the
    // streaming state ends even if no event frames reach the browser.
    async syncLocalTranscript(threadId, requestId) {
      if (this.localThreadId !== threadId) {
        this.stopLocalTranscriptSync();
        return;
      }
      const response = await fetch(`/api/connectors/threads/${threadId}`, { credentials: 'same-origin' });
      if (!response.ok) return;
      const data = await response.json();
      if (this.localThreadId !== threadId) return;
      const latest = data.latestRun;
      if (!latest || latest.request_id !== requestId) {
        this.stopLocalTranscriptSync();
        return;
      }
      const terminal = ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(latest.status);
      const sseRecent = this.localSawSse && Date.now() - (this.localLastSseAt || 0) < 5000;
      const missedRecap = terminal && data.messages?.some(row => row.role === 'recap'
        && !this.messages.some(m => m.role === 'recap' && Number(m.connector_sequence) === Number(row.connector_sequence)));
      if (sseRecent && !missedRecap) {
        // SSE is delivering events (or delivered very recently). Never let the
        // polling fallback overwrite partial streamed text. Only close the UI
        // if the persisted run is terminal but its terminal frame was lost.
        if (terminal) {
          this.localStopped = false;
          this.setStreaming(false);
          this.localApprovals = [];
          this.localInputs = [];
          this.finishRecap();
          this.stopLocalEvents();
          this.renderThread();
          this.renderConnectorStatus();
        }
        return;
      }
      if (!missedRecap && !this.localSawSse && Date.now() - (this.localTranscriptStartedAt || 0) < 3000) return;
      const messages = Array.isArray(data.messages) ? data.messages : [];
      if (messages.length) {
        // The persisted transcript includes tool calls and reasoning, so the
        // fallback shows the same timeline the SSE path would have produced,
        // while keeping existing rows/objects stable so expanded tool cards
        // and the DOM do not reset on every poll.
        const reconciled = this.reconcileLocalMessages(messages);
        if (Array.isArray(this.messages)) this.messages.splice(0, this.messages.length, ...reconciled);
        else this.messages = reconciled;
        this._invalidateMessageRenderCache?.();
        const lastAssistant = [...this.messages].reverse()
          .find(message => message.role === 'assistant' && message.content);
        this.localAssistant = lastAssistant?.content || '';
        this.localDeltaSuppressed = true;
        this.renderThread();
      }
      if (Number.isSafeInteger(data.connectorSequence) && data.connectorSequence > this.localSequence) {
        this.localSequence = data.connectorSequence;
      }
      if (latest.status === 'running') this.refreshLocalPending().catch(() => {});
      if (terminal) {
        this.localStopped = false;
        this.setStreaming(false);
        this.localApprovals = [];
        this.localInputs = [];
        this.finishRecap();
        this.stopLocalEvents();
        this.renderThread();
        this.renderConnectorStatus();
      }
    },

    hasDuplicateRecentAssistant(text) {
      const norm = String(text || '').trim();
      if (!norm) return false;
      for (let i = this.messages.length - 1; i >= 0; i -= 1) {
        const msg = this.messages[i];
        if (msg?.role === 'user') break;
        if (msg?.role === 'assistant' && !msg.tool_calls && (msg.content || '').trim() === norm) return true;
      }
      return false;
    },

    async stopCurrentRun() {
      if (this.runLocation !== 'local') {
        this.abort?.abort();
        this.setStreaming(false);
        return;
      }
      const requestId = this.currentRequestId || this.localRequestId || this.crRunRequestId;
      if (!this.localThreadId || !requestId) {
        this.setStreaming(false);
        return;
      }
      const button = document.getElementById('baStop');
      if (button) button.disabled = true;
      try {
        const response = await fetch(`/api/connectors/threads/${this.localThreadId}/runs/${encodeURIComponent(requestId)}/cancel`, {
          method: 'POST', credentials: 'same-origin', headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }), body: '{}',
        });
        const data = await response.json().catch(() => ({}));
        if (response.status === 409) {
          this.localStopped = true;
          this.setStreaming(false);
          this.renderThread();
          return;
        }
        if (!response.ok) throw new Error(data.error || t('取消运行失败'));
        // Wait for the connector's terminal status event before closing the
        // event stream. Closing immediately can race the status relay.
        this.localStopped = true;
        this.setStreaming(false);
        this.renderThread();
      } catch (error) {
        this.appendError(error.message || t('取消运行失败'));
      } finally {
        if (button) button.disabled = false;
      }
    },

    async verifyLocalRun(threadId, requestId) {
      try {
        const response = await fetch(`/api/connectors/threads/${threadId}/runs/${encodeURIComponent(requestId)}/status`, { credentials: 'same-origin' });
        if (!response.ok) return null;
        return await response.json();
      } catch (_) { return null; }
    },

    async startLocalRunWithRecovery(threadId, requestId, prompt, attachments = []) {
      const model = this.selectedModel();
      const permission = this.selectedPermission();
      const recap = this.connectorById(this.connectorId)?.supportsRecap ? this.recapOverride ?? undefined : undefined;
      const post = async () => {
        const response = await fetch(`/api/connectors/threads/${threadId}/runs`, {
          method: 'POST', credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ prompt, requestId, recap, ...(model ? { model } : {}), permission,
            ...(attachments.length ? { attachments } : {}),
            ...(permission === 'bypassPermissions' ? { confirmed: true } : {}) }),
        });
        const data = await response.json().catch(() => ({}));
        return { response, data };
      };
      let outcome = await post();
      if (outcome.response.status >= 500) {
        const status = await this.verifyLocalRun(threadId, requestId);
        if (status?.status === 'running') return { response: { ok: true }, data: status };
        if (!status) outcome = await post();
      }
      return outcome;
    },

    async readLocalEvents(response, signal, onEvent) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() || '';
        for (const part of parts) {
          const dataLine = part.split('\n').find(line => line.startsWith('data: '));
          if (!dataLine) continue;
          let event;
          try { event = JSON.parse(dataLine.slice(6)); } catch (_) { continue; }
          if (!signal.aborted) onEvent(event);
        }
      }
    },

    async connectLocalEvents(threadId, requestId) {
      this.stopLocalEvents();
      const abort = new AbortController();
      this.localEventAbort = abort;
      this.currentRequestId = requestId;
      if (requestId) this.startLocalTranscriptSync(threadId, requestId);
      try {
        const response = await fetch(`/api/connectors/threads/${threadId}/events?after=${encodeURIComponent(this.localSequence || 0)}`, {
          credentials: 'same-origin', headers: { Accept: 'text/event-stream' }, signal: abort.signal,
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || t('事件流连接失败'));
        }
        await this.readLocalEvents(response, abort.signal, event => this.handleLocalEvent(event, requestId));
      } catch (error) {
        if (error.name !== 'AbortError') this.appendError(error.message || t('本地事件流中断'));
      } finally {
        if (this.localEventAbort === abort) this.localEventAbort = null;
        const latest = !abort.signal.aborted ? await this.syncLocalRun(threadId, requestId) : null;
        // A CR restart or proxy drop ends the stream while the daemon run keeps
        // going. Reconnect so tool calls, approvals and the terminal status are
        // resumed instead of leaving an empty reply behind.
        // Keep the session stream alive while the page is open. This is also
        // what makes a TUI-started run appear without a CR-owned request.
        if (!abort.signal.aborted && this.localThreadId === threadId
          && this.connectorById(this.connectorId)?.online) {
          if (this.localReconnectTimer) clearTimeout(this.localReconnectTimer);
          this.localReconnectTimer = setTimeout(() => {
            this.localReconnectTimer = null;
            if (this.localThreadId === threadId) {
              this.refreshLocalPending().catch(() => {});
              this.connectLocalEvents(threadId, requestId).catch(() => {});
            }
          }, 1500);
        }
      }
    },

    async syncLocalRun(threadId, requestId) {
      try {
        const response = await fetch(`/api/connectors/threads/${threadId}/runs/${encodeURIComponent(requestId)}/status`, { credentials: 'same-origin' });
        if (!response.ok) return null;
        const latest = await response.json();
        if (!latest || latest.requestId !== requestId) {
          if (this.localStopped) this.stopLocalEvents();
          return null;
        }
        this.currentRequestId = latest.requestId;
        this.currentRunId = latest.runId || this.currentRunId;
        if (latest.status === 'interrupted') {
          this.localInterrupted = requestId;
          this.localReviewReady = !!latest.reviewedAt;
          this.localStopped = false;
        } else if (['succeeded', 'failed', 'cancelled'].includes(latest.status)) {
          this.localStopped = false;
        }
        if (['succeeded', 'failed', 'cancelled'].includes(latest.status)) {
          this.localStopped = false;
          this.setStreaming(false);
          this.localApprovals = [];
          this.localInputs = [];
          this.finishRecap();
          this.stopLocalEvents();
        }
        this.renderConnectorStatus();
        this.renderThread();
        return latest;
      } catch (_) {
        return null;
      }
    },

    handleLocalEvent(event, requestId) {
      const kind = event.kind || (typeof event.event === 'string' ? event.event : event.event?.type);
      if (event.kind) {
        this.localSawSse = true;
        this.localLastSseAt = Date.now();
      }
      const sequence = Number(event.sequence || event.event?.sequence || 0);
      if (sequence > this.localSequence) this.localSequence = sequence;
      if (kind === 'run.status' && event.status === 'interrupted') {
        const activeRequestId = event.requestId || this.currentRequestId || requestId;
        if (!activeRequestId || activeRequestId === (this.currentRequestId || requestId)) {
          const owned = !!activeRequestId && activeRequestId === this.crRunRequestId;
          if (owned) {
            this.localInterrupted = activeRequestId;
            this.localReviewReady = false;
          } else {
            this.localInterrupted = null;
            this.localReviewReady = false;
            this.messages.push({ role: 'system', content: t('本机运行已中断') });
          }
          this.localStopped = false;
          this.setStreaming(false);
          this.localApprovals = [];
          this.localInputs = [];
          this.localRecap = null;
          this.renderConnectorStatus();
          this.renderThread();
        }
        return;
      }
      const activeRequestId = this.currentRequestId || requestId;
      const sameRun = !!event.runId && !!this.currentRunId && event.runId === this.currentRunId;
      const runMismatch = !!event.runId && !!this.currentRunId && !sameRun;
      const requestMismatch = !!event.requestId && !!activeRequestId
        && event.requestId !== activeRequestId && !sameRun;
      if (runMismatch || requestMismatch) {
        // A run started from the local TUI may appear while CR is idle. Adopt
        // it instead of dropping every event for a different run id.
        if (this.streaming) return;
        this.currentRequestId = event.requestId || null;
        this.currentRunId = event.runId || null;
        this.crRunRequestId = null;
        this.localAssistant = '';
        this.localReasoning = '';
      }
      // Approval events carry the run id but not the request id; fill it in
      // when the same run's stream starts.
      if (event.requestId && (!this.currentRequestId || sameRun)) this.currentRequestId = event.requestId;
      if (event.runId) this.currentRunId = event.runId;
      if (kind === 'permission.changed') {
        if (event.permissionMode) {
          const permission = this._permissionAlias(event.permissionMode);
          this.syncPermissionSelect(permission);
          try { localStorage.setItem('baPermission', permission); } catch (_) {}
        }
        return;
      }
      if (kind === 'approval.resolved') {
        const card = typeof CSS !== 'undefined'
          ? document.querySelector(`[data-approval-card="${CSS.escape(event.approvalId)}"]`)
          : null;
        this.localApprovals = this.localApprovals.filter(item => item.approvalId !== event.approvalId);
        if (card && card.classList) {
          card.classList.add('cr-fade-out');
          setTimeout(() => { card.remove(); this.renderThread(); }, 120);
        } else {
          this.renderThread();
        }
        return;
      }
      if (kind === 'input.resolved') {
        const card = typeof CSS !== 'undefined'
          ? document.querySelector(`[data-input-card="${CSS.escape(event.inputRequestId)}"]`)
          : null;
        this.localInputs = this.localInputs.filter(item => item.inputRequestId !== event.inputRequestId);
        if (card && card.classList) {
          card.classList.add('cr-fade-out');
          setTimeout(() => { card.remove(); this.renderThread(); }, 120);
        } else {
          this.renderThread();
        }
        return;
      }
      if (kind === 'approval.requested') {
          // Pending events can arrive before the first run.status frame (or for
          // a TUI-origin run with no CR ledger row). Only reject an event when
          // we already know a different run is active.
          if (this.currentRunId && event.runId && event.runId !== this.currentRunId) return;
          if (!this.currentRunId && event.runId) this.currentRunId = event.runId;
        if (!this.localApprovals.some(item => item.approvalId === event.approvalId)) {
          this.localApprovals.push(event);
          this._newApprovals.add(event.approvalId);
        }
        if (!this.streaming) { this.localStopped = true; this.setStreaming(true); }
        this.renderThread();
        return;
      }
      if (kind === 'input.requested') {
          // See approval.requested above: accept pending questions when the
          // active run id is not known yet.
          if (this.currentRunId && event.runId && event.runId !== this.currentRunId) return;
          if (!this.currentRunId && event.runId) this.currentRunId = event.runId;
        if (!this.localInputs.some(item => item.inputRequestId === event.inputRequestId)) {
          this.localInputs.push(event);
          this._newInputs.add(event.inputRequestId);
        }
        if (!this.streaming) { this.localStopped = true; this.setStreaming(true); }
        this.renderThread();
        return;
      }
      // Canonical events have a sequence and replay on reconnect; the hub also sends
      // unsequenced control copies for older clients. Only consume the former.
      if (kind === 'run.event' && event.event?.type?.startsWith('recap.')) {
        const { type, payload = {} } = event.event;
        if (type === 'recap.started') {
          this.localRecap = { status: 'reviewing', cycle: payload.cycle, runId: event.runId };
          if (!this.streaming) this.setStreaming(true);
        } else if (['recap.feedback', 'recap.failed', 'recap.completed'].includes(type)) {
          if (this.messages.some(m => m.role === 'recap' && Number(m.connector_sequence) === sequence)) return;
          const status = type === 'recap.feedback' ? 'incomplete' : type === 'recap.failed' ? 'failed' : payload.status;
          const meta = { ...payload, status, runId: event.runId, neededFromUser: payload.needed_from_user };
          this.messages.push({ role: 'recap', content: payload.summary || '', tool_calls: meta, connector_sequence: sequence, _new: true });
          this.localRecap = status === 'paused' ? meta : null;
          this.localAssistant = '';
          this.localReasoning = '';
        }
        this.renderThread();
        return;
      }
      if (kind === 'run.status') {
        if (event.status === 'running') {
          this.localRecap = null;
          this.currentRunId = event.runId || this.currentRunId;
          this.localStopped = true;
          this.setStreaming(true);
          if (this.localInterrupted && (!event.requestId || event.requestId === this.localInterrupted)) {
            this.localInterrupted = null;
            this.localReviewReady = false;
          }
          // Reconciliation after a reconnect restored a run and backfilled
          // missed events; reload instead of leaving the stale transcript.
          if (event.recovered && this.localThreadId) {
            this.loadLocalThread(this.localThreadId).catch(() => {});
          } else {
            this.renderConnectorStatus();
            this.renderThread();
          }
          return;
        }
        if (['succeeded', 'failed', 'cancelled'].includes(event.status)) {
          const owned = !!event.requestId && event.requestId === this.crRunRequestId;
          this.localStopped = false;
          this.setStreaming(false);
          // TUI-origin runs share the session-level SSE stream; never close it
          // on their terminal status or later runs would stop appearing.
          if (owned) this.stopLocalEvents();
          else this.crRunRequestId = null;
          this.localApprovals = [];
          this.localInputs = [];
          this.finishRecap();
          this.localAssistant = '';
          this.localReasoning = '';
          if (event.recovered && this.localThreadId) {
            this.loadLocalThread(this.localThreadId).catch(() => {});
            return;
          }
          this.renderThread();
        }
        return;
      }
      if (kind === 'run.event') {
        if (!this.streaming) { this.localStopped = true; this.setStreaming(true); }
        const canonical = event.event || {};
        if (canonical.type === 'user.input' && typeof canonical.payload?.text === 'string') {
          const text = canonical.payload.text;
          const reqId = event.requestId || activeRequestId;
          // CR 已经乐观地把这条提示推给用户了；daemon 回显时不要再插一条，
          // 否则同一条消息会在会话里出现两次。
          const echoIndex = this.pendingUserEchoes.indexOf(text);
          if (echoIndex >= 0) {
            this.pendingUserEchoes.splice(echoIndex, 1);
            if (reqId) {
              if (!this._seenUserRequestIds) this._seenUserRequestIds = new Set();
              this._seenUserRequestIds.add(reqId);
            }
            // 排队消息投递成功：去掉乐观气泡上的「已排队」标记。
            const queued = [...this.messages].reverse().find(item => item._queued && item.content === text);
            if (queued) { queued._queued = false; this.renderThread(); }
            return;
          }
          if (reqId) {
            if (!this._seenUserRequestIds) this._seenUserRequestIds = new Set();
            if (this._seenUserRequestIds.has(reqId)) return;
            this._seenUserRequestIds.add(reqId);
          }
          const last = this.messages[this.messages.length - 1];
          if (!(last?.role === 'user' && last.content === text)) this.messages.push({ role: 'user', content: text, _new: true });
          this.renderThread();
        } else if (canonical.type === 'assistant.delta' && typeof canonical.payload?.text === 'string') {
          if (this.localDeltaSuppressed) return;
          // A new answer segment starts a new thinking segment; never carry the
          // previous reasoning text into the next one.
          this.localReasoning = '';
          this.localAssistant += canonical.payload.text;
          const last = this.messages[this.messages.length - 1];
          if (last?.role === 'assistant' && !last.tool_calls) last.content = this.localAssistant;
          else this.messages.push({ role: 'assistant', content: this.localAssistant, _new: true });
          this.renderThread();
        } else if (canonical.type === 'assistant.message.completed' && typeof canonical.payload?.text === 'string') {
          this.localDeltaSuppressed = false;
          this.localReasoning = '';
          this.localAssistant = canonical.payload.text;
          const last = this.messages[this.messages.length - 1];
          if (last?.role === 'assistant') last.content = this.localAssistant;
          else if (!this.hasDuplicateRecentAssistant(this.localAssistant)) {
            this.messages.push({ role: 'assistant', content: this.localAssistant, _new: true });
          }
          this.renderThread();
        } else if (canonical.type === 'assistant.reasoning' && typeof canonical.payload?.text === 'string') {
          const text = canonical.payload.text;
          this.localAssistant = '';
          const last = this.messages[this.messages.length - 1];
          if (last?.role === 'reasoning') {
            this.localReasoning += text;
            last.content = this.localReasoning;
          } else {
            this.localReasoning = text;
            const reasoning = { role: 'reasoning', content: this.localReasoning, _new: true };
            // The composer creates an empty assistant bubble before events
            // arrive; thinking belongs before that bubble, not after it.
            if (last?.role === 'assistant' && !last.content && !last.tool_calls) {
              this.messages.splice(this.messages.length - 1, 0, reasoning);
            } else {
              this.messages.push(reasoning);
            }
          }
          this.renderThread();
        } else if (canonical.type === 'plan.updated') {
          const payload = canonical.payload || {};
          this.localPlan = {
            steps: Array.isArray(payload.steps) ? payload.steps : [],
            note: typeof payload.note === 'string' ? payload.note : null,
          };
          this.renderLocalPlan();
        } else if (canonical.type === 'tool.requested') {
          const payload = canonical.payload || {};
          this.localAssistant = '';
          this.localReasoning = '';
          const callId = payload.call_id || null;
          const existing = callId
            ? this.messages.find(message => message.role === 'tool'
              && message.tool_call_id === callId && message.tool_calls?.status === 'running')
            : null;
          if (existing) {
            // Retried model turns can repeat the request for the same call.
            existing.tool_name = payload.tool || existing.tool_name;
            existing.tool_calls = { arguments: payload.arguments ?? null, status: 'running' };
            existing.content = '';
          } else {
            const toolMessage = {
              role: 'tool',
              tool_name: payload.tool || 'tool',
              tool_call_id: callId,
              tool_calls: { arguments: payload.arguments ?? null, status: 'running' },
              content: '',
              _new: true,
            };
            // Same as reasoning: keep the empty assistant placeholder after
            // the activity row instead of above it.
            const last = this.messages[this.messages.length - 1];
            if (last?.role === 'assistant' && !last.content && !last.tool_calls) {
              this.messages.splice(this.messages.length - 1, 0, toolMessage);
            } else {
              this.messages.push(toolMessage);
            }
          }
          this.renderThread();
        } else if (canonical.type === 'tool.output' && (typeof canonical.payload?.text === 'string' || Array.isArray(canonical.payload?.attachments))) {
          const message = this.findLocalTool(canonical.payload);
          if (message) {
            message.content = (message.content || '') + (canonical.payload.text || '');
            const incoming = normalizeAttachmentList(canonical.payload.attachments);
            if (incoming.length) {
              const merged = normalizeAttachmentList(message.attachments);
              for (const item of incoming) {
                if (!merged.some(existing => (item.id && existing.id === item.id) || (item.path && existing.path === item.path))) merged.push(item);
              }
              message.attachments = merged;
            }
            this.renderThread();
          }
        } else if (canonical.type === 'tool.completed' || canonical.type === 'tool.failed') {
          const payload = canonical.payload || {};
          const message = this.findLocalTool(payload);
          if (message) {
            const meta = message.tool_calls && typeof message.tool_calls === 'object'
              ? message.tool_calls
              : {};
            meta.status = canonical.type === 'tool.completed'
              ? (payload.ok === false ? 'failed' : 'succeeded')
              : 'failed';
            if (canonical.type === 'tool.failed' && typeof payload.error === 'string') {
              meta.error = payload.error;
            }
            message.tool_calls = meta;
            if (meta.status === 'failed') this.offerErrorShare(message);
            else this.renderThread();
          }
        }
      }
    },

    updateStreamingBubble(row, message, live) {
      const body = row.querySelector('.ba-markdown');
      const thought = row.querySelector('.ba-thinking-detail pre');
      if (!body) return false;
      const content = String(message.content || '');
      const reasoning = message.reasoning ? String(message.reasoning) : '';
      if (reasoning && !thought) return false;
      if (thought) thought.textContent = reasoning;
      if (watchLayout && page.streaming && !watchMarkdownNeedsPreview(content)) {
        body.classList.add('ba-markdown--streaming');
        const previous = body.textContent;
        if (previous !== content) {
          body.textContent = content;
          body._renderedHtml = content;
        }
        return true;
      }
      if (this.streaming && live) {
        body.classList.add('ba-markdown--streaming');
        const previous = body.textContent;
        if (previous !== content) {
          body.textContent = content;
          if (motion() && content.length <= 1800) revealText(body, { textContent: previous, _fadeTimes: body._fadeTimes });
        }
        return true;
      }
      body.classList.remove('ba-markdown--streaming');
      const rendered = this.renderRich(content);
      if (body._renderedHtml !== rendered) {
        const previous = { textContent: body.textContent, _fadeTimes: body._fadeTimes };
        body._renderedHtml = rendered;
        body.innerHTML = rendered;
        if (live && motion()) revealText(body, previous);
      }
      return true;
    },

    latestRecapRow() {
      for (let index = this.messages.length - 1; index >= 0; index -= 1) {
        const message = this.messages[index];
        if (message.role === 'recap') return message;
      }
      return null;
    },

    finishRecap() {
      const row = this.latestRecapRow();
      this.localRecap = row?.tool_calls?.status === 'paused'
        ? { ...row.tool_calls, summary: row.content } : null;
    },

    async refreshLocalPending() {
      if (!this.localThreadId) return;
      if (this._pendingRefresh) return this._pendingRefresh;
      const connector = this.connectorById(this.connectorId);
      if (!connector?.online) return;
      this._pendingRefresh = (async () => {
        const threadId = this.localThreadId;
        try {
        // The connector returns the session's authoritative pending set. Do not
        // filter by the last known run id: a TUI-origin run has no CR ledger
        // row, and the previous run may already be terminal.
        const response = await fetch(`/api/connectors/threads/${threadId}/pending`, { credentials: 'same-origin' });
        if (!response.ok) return;
        const data = await response.json();
        if (this.localThreadId !== threadId) return;
        const previousApprovals = new Set(this.localApprovals.map(item => item.approvalId));
        const previousInputs = new Set(this.localInputs.map(item => item.inputRequestId));
        this.localApprovals = Array.isArray(data.approvals) ? data.approvals : [];
        this.localInputs = Array.isArray(data.inputs) ? data.inputs : [];
        if (this.localRecap?.status !== 'reviewing') this.localRecap = data.recap?.status === 'paused' ? data.recap : null;
        const pendingRunId = this.localRecap?.runId || this.localInputs[0]?.runId || this.localApprovals[0]?.runId;
        if (pendingRunId) this.currentRunId = pendingRunId;
        if (this.localApprovals.length || this.localInputs.length) {
          if (!this.streaming) { this.localStopped = true; this.setStreaming(true); }
        }
        for (const item of this.localApprovals) if (!previousApprovals.has(item.approvalId)) this._newApprovals.add(item.approvalId);
        for (const item of this.localInputs) if (!previousInputs.has(item.inputRequestId)) this._newInputs.add(item.inputRequestId);
        this.renderThread();
        } catch (_) {}
      })().finally(() => { this._pendingRefresh = null; });
      return this._pendingRefresh;
    },

    async decideLocalApproval(approvalId, runId, allow) {
      if (!this.localThreadId) return;
      try {
        const response = await fetch(`/api/connectors/threads/${this.localThreadId}/pending/${encodeURIComponent(approvalId)}/approval`, {
          method: 'POST', credentials: 'same-origin', headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ allow, runId }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('审批提交失败'));
        const card = document.querySelector(`[data-approval-card="${CSS.escape(approvalId)}"]`);
        await this.fadeRemove(card);
        this.localApprovals = this.localApprovals.filter(item => item.approvalId !== approvalId);
        this.renderThread();
      } catch (error) { this.appendError(error.message); }
    },

    async answerLocalInput(inputRequestId, runId) {
      if (!this.localThreadId) return;
      const item = this.localInputs.find(entry => entry.inputRequestId === inputRequestId);
      if (!item) return;
      const composed = this.composeLocalInputAnswer(item);
      if (composed.error) {
        if (typeof composed.index === 'number') this.setQuestionPage(inputRequestId, composed.index, true);
        this.appendError(composed.error);
        return;
      }
      const effectiveRunId = runId || item.runId;
      try {
        const response = await fetch(`/api/connectors/threads/${this.localThreadId}/pending/${encodeURIComponent(inputRequestId)}/input`, {
          method: 'POST', credentials: 'same-origin', headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ answer: composed.answer, ...(effectiveRunId ? { runId: effectiveRunId } : {}) }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('回答提交失败'));
        const card = document.querySelector(`[data-input-card="${CSS.escape(inputRequestId)}"]`);
        await this.fadeRemove(card);
        delete this.questionPages[inputRequestId];
        this.localInputs = this.localInputs.filter(item => item.inputRequestId !== inputRequestId);
        this.renderThread();
      } catch (error) { this.appendError(error.message); }
    },

    async reviewLocalRun(requestId) {
      if (!this.localThreadId) return;
      try {
        if (!this.localReviewReady) {
          const response = await fetch(`/api/connectors/threads/${this.localThreadId}/runs/${encodeURIComponent(requestId)}/review`, {
            method: 'POST', credentials: 'same-origin', headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ reviewed: true }),
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || t('核查确认失败'));
          this.localReviewReady = true;
          this.renderConnectorStatus();
          this.renderThread();
          return;
        }
        const retry = await fetch(`/api/connectors/threads/${this.localThreadId}/runs/${encodeURIComponent(requestId)}/retry`, {
          method: 'POST', credentials: 'same-origin', headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ reviewed: true }),
        });
        const resumed = await retry.json().catch(() => ({}));
        if (!retry.ok) throw new Error(resumed.error || t('连接器未恢复运行'));
        this.localInterrupted = null;
        this.localReviewReady = false;
        this.localStopped = resumed.status === 'running';
        this.setStreaming(resumed.status === 'running');
        this.currentRequestId = resumed.requestId;
        this.currentRunId = resumed.runId || null;
        this.renderConnectorStatus();
        this.renderThread();
        if (resumed.status === 'running') await this.connectLocalEvents(this.localThreadId, resumed.requestId);
      } catch (error) { this.appendError(error.message); }
    },

    computeWorkStatusText() {
      if (this.localRecap?.status === 'reviewing') return t('正在复核结果...');
      const runningTool = [...this.messages].reverse().find(m => m.role === 'tool' && m.tool_calls?.status === 'running');
      if (runningTool) {
        const args = runningTool.tool_calls?.arguments || {};
        const cmd = args.command || args.cmd || args.CommandLine || args.script;
        if (typeof cmd === 'string' && cmd.trim()) {
          const singleLine = cmd.trim().replace(/\s+/g, ' ');
          return `${t('正在执行命令')}：${singleLine}`;
        }
        const name = runningTool.tool_name || 'tool';
        return `${t('正在执行')}：${name}`;
      }
      if (this.localAssistant) return t('正在回复...');
      if (this.localReasoning) return t('正在思考...');
      for (let i = this.messages.length - 1; i >= 0; i -= 1) {
        const m = this.messages[i];
        if (m.role === 'user') break;
        if (m.role === 'assistant' && m.content) return t('正在回复...');
        if (m.role === 'reasoning' || (m.role === 'assistant' && m.reasoning)) return t('正在思考...');
      }
      return t('正在思考...');
    },

    updateWorkStatus() {
      const host = document.getElementById('baWorkStatus');
      const textEl = document.getElementById('baWorkStatusText');
      if (!host) return;
      const active = Boolean(this.streaming);
      const hidden = String(!active);
      if (host.dataset.baHidden !== hidden) {
        host.dataset.baHidden = hidden;
        host.hidden = !active;
      }
      if (!active || !textEl) return;
      const text = this.computeWorkStatusText();
      if (textEl.textContent !== text) textEl.textContent = text;
    },

    setStreaming(active) {
      this.streaming = active;
      const send = document.getElementById('baSend');
      const stop = document.getElementById('baStop');
      if (send) send.hidden = active;
      if (stop) stop.hidden = !active;
      const star = document.getElementById('baStar');
      if (star) star.hidden = !active;
      this.syncComposerState();
      this.updateWorkStatus();
      if (this.activeId) {
        const row = document.querySelector(`#baHistoryList .chat-row[data-id="${Number(this.activeId)}"]`);
        if (row) {
          if (active) row.setAttribute('data-status', 'running');
          else row.removeAttribute('data-status');
        }
        const item = this._lastHistoryArgs?.items?.find(it => !it.unbound && Number(it.id) === Number(this.activeId));
        if (item) item.running = Boolean(active);
      }
      this.mountBloraLoader(star, active);
    },

    appendError(message) {
      const thread = document.getElementById('baThread');
      const empty = thread?.querySelector('blora-empty');
      if (empty) empty.remove();
      const node = document.createElement('div');
      node.className = 'ba-bubble ba-bubble--assistant cr-fade-in';
      node.textContent = message;
      thread?.appendChild(node);
    },

    async sendChat(text, model, attachments = []) {
      const system = document.getElementById('baSystem')?.value || '';
      const temperature = Number(document.getElementById('baTemperature')?.value || 1);
      const maxTokens = Number(document.getElementById('baMaxTokens')?.value || 4096);
      const thinking = document.getElementById('baThinking')?.checked !== false;
      const reasoningEffort = document.getElementById('baReasoning')?.value || 'medium';
      const { combinedText, imageUrls } = this.buildChatPromptAndImages(text, attachments);
      const displayAttachments = (attachments || []).map(item => ({
        id: item.id,
        kind: item.kind,
        filename: item.filename,
        mime: item.mime,
        byte_size: item.bytes,
        ...(item.kind === 'image' && item.dataUrl ? { dataUrl: item.dataUrl } : {})
      }));
      this.messages.push({
        role: 'user',
        content: text || t('（已附加资料）'),
        ...(displayAttachments.length ? { attachments: displayAttachments } : {}),
        _new: true
      });
      this.messages.push({ role: 'assistant', content: '', reasoning: '' });
      this.renderThread();
      this.setStreaming(true);
      this.abort = new AbortController();
      let full = '';
      let reasoning = '';
      let streamError = null;
      try {
        const apiMessages = [];
        if (system) apiMessages.push({ role: 'system', content: system });
        const history = this.messages.slice(0, -1);
        history.forEach((message, idx) => {
          if (message.role !== 'user' && message.role !== 'assistant') return;
          if (idx === history.length - 1 && message.role === 'user' && (imageUrls.length || combinedText !== (message.content || ''))) {
            if (imageUrls.length) {
              apiMessages.push({
                role: 'user',
                content: [
                  { type: 'text', text: combinedText || t('请查看图片') },
                  ...imageUrls.map(url => ({ type: 'image_url', image_url: { url } }))
                ]
              });
            } else {
              apiMessages.push({ role: 'user', content: combinedText });
            }
          } else {
            apiMessages.push({ role: message.role, content: message.content || '' });
          }
        });
        const response = await fetch('/api/playground/chat', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: apiMessages,
            temperature,
            max_tokens: maxTokens,
            stream: true,
            thinking,
            reasoning_effort: reasoningEffort
          }),
          signal: this.abort.signal
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || `${t('请求失败 (')}${response.status})`);
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]') continue;
            let parsed;
            try { parsed = JSON.parse(data); } catch (_) { continue; }
            if (parsed.error) {
              streamError = new Error(parsed.error.message || t('上游流式响应失败'));
              break;
            }
            const delta = parsed.choices?.[0]?.delta;
            if (delta?.reasoning_content) reasoning += delta.reasoning_content;
            if (delta?.content) full += delta.content;
            const last = this.messages[this.messages.length - 1];
            last.content = full;
            last.reasoning = reasoning;
            this.renderThread();
          }
        }
        await this.persistChat(model, system, temperature, maxTokens);
        if (streamError) throw streamError;
      } catch (err) {
        const last = this.messages[this.messages.length - 1];
        if (err.name === 'AbortError') {
          if (last && last.role === 'assistant' && !last.content && !last.reasoning) this.messages.pop();
        } else if (last && last.role === 'assistant' && !last.content && !last.reasoning) {
          last.content = err.message || t('请求失败');
        } else {
          this.messages.push({ role: 'assistant', content: err.message || t('请求失败') });
        }
        this.renderThread();
      } finally {
        this.setStreaming(false);
        this.abort = null;
        this.loadBalance();
      }
    },

    async persistChat(model, system, temperature, maxTokens) {
      const payload = this.messages.filter(message => message.role === 'user' || message.role === 'assistant').map(message => {
        const attachments = normalizeAttachmentList(message.attachments).map(({ dataUrl, ...meta }) => meta);
        return {
          role: message.role,
          content: message.content || '',
          reasoning: message.reasoning || null,
          ...(attachments.length ? { meta: { attachments } } : {}),
        };
      });
      const headers = await this.csrfHeaders({ 'Content-Type': 'application/json' });
      if (!this.activeId) {
        const created = await fetch('/api/conversations', {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({
            title: (payload.find(message => message.role === 'user')?.content || t('新对话')).slice(0, 40),
            model,
            system_prompt: system,
            temperature,
            max_tokens: maxTokens,
            messages: payload
          })
        });
        const data = await created.json().catch(() => ({}));
        if (!created.ok || !data.id) throw new Error(data.error || t('保存对话失败'));
        this.activeId = data.id;
      } else {
        const saved = await fetch(`/api/conversations/${this.activeId}/messages`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ messages: payload })
        });
        if (!saved.ok) {
          const data = await saved.json().catch(() => ({}));
          throw new Error(data.error || t('保存对话失败'));
        }
      }
      this.loadHistory();
    },

    async sendImage(text, model) {
      this.setStreaming(true);
      this.abort = new AbortController();
      try {
        const response = await fetch('/api/agent/images', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            prompt: text,
            size: document.getElementById('baImageSize')?.value || '1024x1024'
          }),
          signal: this.abort.signal
        });
        const data = await response.json().catch(() => ({}));
        if (response.status === 404 && !data.error) return this.showUnavailable();
        if (!response.ok) throw new Error(data.error || `${t('生成失败 (')}${response.status})`);
        this.images.unshift(data);
        this.showImage(data.id);
      } catch (err) {
        if (err.name !== 'AbortError') this.appendError(err.message || t('生成失败'));
      } finally {
        this.setStreaming(false);
        this.abort = null;
        this.loadBalance();
      }
    },

    async sendManage(text, model, attachmentIds = []) {
      const attachments = (this.draftAttachments || []).map(item => ({
        id: item.id,
        kind: item.kind,
        filename: item.filename,
        mime: item.mime,
        byte_size: item.bytes,
        truncated: item.truncated === true,
        source: item.source || 'upload',
        url: item.url || null
      }));
      this.messages.push({
        role: 'user',
        content: text || t('（已附加资料）'),
        attachments
      });
      this.renderThread();
      await this.readManageStream('/api/agent/manage/runs', {
        thread_id: this.activeId,
        model,
        text,
        attachment_ids: attachmentIds
      });
    },

    async decide(approvalId, decision) {
      if (!approvalId || this.streaming) return;
      this.pendingApproval = null;
      const model = this.selectedModel();
      await this.readManageStream(`/api/agent/manage/approvals/${approvalId}`, { decision, model });
    },

    async readManageStream(url, body) {
      this.setStreaming(true);
      this.abort = new AbortController();
      let assistant = '';
      let failure = '';
      try {
        const response = await fetch(url, {
          method: 'POST',
          credentials: 'same-origin',
          headers: await this.csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(body),
          signal: this.abort.signal
        });
        if (response.status === 404) return this.showUnavailable();
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          const error = new Error(data.error || `${t('请求失败 (')}${response.status})`);
          error.code = data.code;
          throw error;
        }
        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('text/event-stream')) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || t('当前模式不可用'));
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop() || '';
          for (const part of parts) {
            const line = part.split('\n').find(item => item.startsWith('data: '));
            if (!line) continue;
            const event = JSON.parse(line.slice(6));
            if (event.type === 'run.started' && event.payload?.thread_id) this.activeId = event.payload.thread_id;
            if (event.type === 'assistant.delta') {
              assistant += event.payload?.text || '';
              this.upsertAssistant(assistant);
            }
            if (event.type === 'tool.requested') assistant = '';
            if (event.type === 'tool.completed') {
              this.messages.push({ role: 'tool', tool_name: event.payload.name, tool_call_id: event.payload.id, content: JSON.stringify(event.payload.output || {}, null, 2) });
              this.renderThread();
            }
            if (event.type === 'approval.required') {
              this.pendingApproval = event.payload;
              this.renderThread();
            }
            if (event.type === 'run.failed') failure = event.payload?.error || t('管理对话失败');
            if (event.type === 'run.completed') assistant = '';
          }
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          failure = err.code === 'stale_multiplier'
            ? t('倍率已变化，请重新生成草案')
            : (err.message || t('请求失败'));
        }
      } finally {
        this.setStreaming(false);
        this.abort = null;
        this.loadBalance();
        if (this.activeId) await this.loadThread(this.activeId);
        this.offerErrorShareForNewFailures();
        if (failure) this.appendError(failure);
      }
    },

    upsertAssistant(text) {
      const last = this.messages[this.messages.length - 1];
      if (!last || last.role !== 'assistant' || last.tool_calls) this.messages.push({ role: 'assistant', content: text });
      else last.content = text;
      this.renderThread();
    },

    showUnavailable() {
      const thread = document.getElementById('baThread');
      setHTML(thread, `<blora-empty title="${t('当前模式不可用')}" description="${t('这个实例没有开放对应接口。')}"></blora-empty>`);
    },

    toggleHistory(open) {
      document.getElementById('baHistory')?.classList.toggle('is-open', open);
      document.getElementById('baOverlay')?.classList.toggle('is-open', open);
    }
  };

  window.BloraAgentPage = page;
}());
