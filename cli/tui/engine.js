'use strict';

// Full-screen terminal engine adapted from Blora-Agent's ratatui visual
// language (theme, canvas, sidebar and dialog chrome), implemented with
// dependency-free ANSI rendering and the SGR mouse hit-map approach.

const { emitKeypressEvents } = require('node:readline');
const { PassThrough } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const { clean, cw, width, cut, pad, wrap } = require('../lib/format');
const { createTheme, PALETTES } = require('./theme');

const DEFAULT_NAV_ICONS = Object.freeze({
  'model-library': '▤', 'my-upstream': '◈', keys: '❖', usage: '▮', projects: '▣', leaderboard: '★',
  balance: '◎', 'audit-logs': '☰', prompts: '❝', sessions: '○', 'blora-agent': '✧',
  'policy-center': '◆', settings: '◇', 'security-settings': '◆', 'notification-settings': '✉',
  'admin-users': '◉', 'admin-policies': '◆', 'admin-model-library': '▤', 'admin-stats': '▮',
  'admin-error-logs': '!', 'admin-audit-logs': '☰', 'admin-prompts': '❝', 'admin-plugins': '❖',
  'admin-settings': '◇', 'admin-teams': '◉', providers: '◈', 'provider-tags': '◇', models: '▤',
  account: '○', overview: '⌂', service: '▣',
});

function navIconFor(icons, page) {
  if (page && typeof page.icon === 'string' && page.icon) return page.icon;
  const id = page && page.id;
  return (icons && icons[id]) || DEFAULT_NAV_ICONS[id] || '·';
}

function visibleInput(value) {
  return [...String(value ?? '')].map(ch => /[\x00-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩]/u.test(ch) ? ' ' : ch).join('');
}

function inputView(value, position, limit) {
  const chars = [...visibleInput(value)];
  const at = Math.max(0, Math.min(position, chars.length));
  let start = at;
  let caret = 0;
  while (start > 0) {
    const size = cw(chars[start - 1]);
    if (caret + size > Math.max(0, limit - 1)) break;
    start--;
    caret += size;
  }
  return { text: cut(chars.slice(start).join(''), limit), start, caret };
}

function atCell(view, cell) {
  let n = 0;
  let used = 0;
  for (const ch of view.text) {
    const step = cw(ch);
    if (used + step / 2 > cell) break;
    used += step;
    n++;
  }
  return view.start + n;
}

function text(value) {
  return Array.isArray(value) ? value.map(text).join('\n')
    : value == null ? '' : typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}

function kindStyle(kind) {
  if (kind === 'heading') return { fg: 'fg', bold: true };
  if (kind === 'muted' || kind === 'mute') return { fg: 'mute' };
  if (kind === 'dim') return { fg: 'dim' };
  if (kind === 'rose') return { fg: 'rose' };
  if (kind === 'sage') return { fg: 'sage' };
  if (kind === 'warning') return { fg: 'amber' };
  if (kind === 'danger') return { fg: 'danger' };
  if (kind === 'label') return { fg: 'dim' };
  if (kind === 'value') return { fg: 'rose', bold: true };
  return { fg: 'fg' };
}

function rowSpans(row) {
  if (Array.isArray(row.spans) && row.spans.length) return row.spans;
  const style = kindStyle(row.kind);
  return [{ text: row.line || '', ...style }];
}

async function runPagedTui({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  api,
  pages,
  authenticate,
  onSessionReset = () => {},
  onLogout = null,
  timers = {},
  title = 'CrewRouter',
  editionBadge = null,
  refreshMs = 10000,
  headerRight = null,
  sidebarFooter = null,
  onAccountClick = null,
  navGroups = null,
  navAreas = null,
  navIcons = null,
  canEnterAdmin = () => false,
  getCapabilities = () => ({}),
  pageCapabilities = {},
} = {}) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') throw new Error('TUI 需要交互式终端。');
  if (typeof api !== 'function' || !Array.isArray(pages) || !pages.length) throw new Error('页面或 API 未配置。');

  const theme = createTheme(env);
  const paint = theme.paint;
  const oldRaw = Boolean(input.isRaw);
  const wasFlowing = input.readableFlowing === true;
  const pageStates = new Map(pages.map(page => [page.id, {
    data: null, loading: false, refreshing: false, lastUpdated: null, error: null,
    scroll: 0, selected: 0, subSelected: 0, tabIndex: 0, tabViews: {}, cache: null, version: 0,
  }]));
  let active = 0;
  let activeArea = Array.isArray(navAreas) && navAreas.length ? navAreas[0].id : null;
  const areaLastPage = new Map();
  let activeAreaFallbackNeedsLoad = false;
  let focus = 'menu';
  let compactMenu = false;
  let compactMenuIndex = 0;
  let busy = false;
  let closed = false;
  const onSignal = () => { closed = true; };
  process.once('SIGTERM', onSignal);
  process.once('SIGHUP', onSignal);
  let authenticated = false;
  let status = '正在连接…';
  let modal = null;
  let hit = {};
  let navHitEntries = [];
  let sequence = 0;
  let rerender = null;
  let pageTimer = null;
  let spinnerTimer = null;
  let spinnerFrame = 0;
  const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let refreshInterval = Math.min(Math.max(Number(refreshMs) || 10000, 2000), 60000);
  function syncSpinner(activeBusy) {
    if (activeBusy && !spinnerTimer && !closed) {
      spinnerTimer = (timers.setInterval || setInterval)(() => {
        if (closed) return;
        spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
        render();
      }, 100);
      if (spinnerTimer && typeof spinnerTimer.unref === 'function') spinnerTimer.unref();
    } else if (!activeBusy && spinnerTimer) {
      (timers.clearInterval || clearInterval)(spinnerTimer);
      spinnerTimer = null;
    }
  }
  const state = () => pageStates.get(pages[active].id);
  function pageAvailable(index) {
    const key = pageCapabilities?.[pages[index]?.id];
    return !key || getCapabilities?.()?.[key] !== false;
  }
  function pageIndexesForIds(ids) {
    return (ids || []).map(id => pages.findIndex(page => page.id === id)).filter(index => index >= 0 && pageAvailable(index));
  }
  function areaAllowed(area) { return !area?.adminOnly || canEnterAdmin() === true; }
  function areaById(id) { return Array.isArray(navAreas) ? navAreas.find(area => area.id === id) || null : null; }
  function visibleAreas() { return Array.isArray(navAreas) ? navAreas.filter(areaAllowed) : []; }
  function groupsForArea(area = areaById(activeArea)) {
    if (!Array.isArray(navGroups) || !navGroups.length) return [{ id: 'all', label: '', pages: pages.map(page => page.id) }];
    if (!Array.isArray(navAreas) || !navAreas.length || !area) return navGroups;
    const groupIds = new Set(area.groups || []);
    return navGroups.filter(group => groupIds.has(group.id));
  }
  function pageIndexesForArea(area) {
    const grouped = groupsForArea(area).flatMap(group => pageIndexesForIds(group.pages));
    const ordered = [...new Set(grouped)];
    if (!Array.isArray(navAreas) || !navAreas.length) for (let index = 0; index < pages.length; index++) if (!ordered.includes(index)) ordered.push(index);
    return ordered;
  }
  function ensureAreaAccess() {
    const currentArea = areaById(activeArea);
    if (!Array.isArray(navAreas) || !navAreas.length) return;
    const currentIndexes = pageIndexesForArea(currentArea);
    if (areaAllowed(currentArea) && currentIndexes.includes(active)) return;
    const fallback = areaAllowed(currentArea) ? currentArea : visibleAreas().find(area => pageIndexesForArea(area).length > 0);
    if (!fallback) return;
    const fallbackIndexes = pageIndexesForArea(fallback);
    const last = areaLastPage.get(fallback.id);
    activeArea = fallback.id;
    active = last != null && fallbackIndexes.includes(last) ? last : (fallbackIndexes[0] ?? active);
    restoreTab(state(), pages[active]);
    focus = 'menu';
    compactMenu = false;
    activeAreaFallbackNeedsLoad = true;
  }
  function switchArea(id) {
    const area = areaById(id);
    if (!area || !areaAllowed(area)) { notify('当前账号无权打开管理后台'); return false; }
    if (area.id === activeArea) { focus = 'menu'; compactMenu = false; render(); return true; }
    rememberTab(state());
    areaLastPage.set(activeArea, active);
    const allowed = pageIndexesForArea(area);
    const restored = areaLastPage.get(area.id);
    activeArea = area.id;
    active = restored != null && allowed.includes(restored) ? restored : (allowed[0] ?? active);
    restoreTab(state(), pages[active]);
    focus = 'menu';
    compactMenu = false;
    if (!state().data) void load(active); else render();
    return true;
  }
  function switchAreaDelta(delta) {
    const areas = visibleAreas();
    if (areas.length < 2) return false;
    const index = Math.max(0, areas.findIndex(area => area.id === activeArea));
    return switchArea(areas[(index + delta + areas.length) % areas.length].id);
  }
  function areaForPage(index) {
    if (!Array.isArray(navAreas) || !navAreas.length) return null;
    const pageId = pages[index]?.id;
    return navAreas.find(area => (area.groups || []).some(groupId => navGroups?.find(group => group.id === groupId)?.pages.includes(pageId))) || null;
  }
  function navigationPageIndexes() {
    return pageIndexesForArea(areaById(activeArea));
  }
  function currentTab(page = pages[active], st = state()) {
    return Array.isArray(page.tabs) && page.tabs.length ? page.tabs[Math.max(0, Math.min(page.tabs.length - 1, st.tabIndex || 0))] : null;
  }
  function rememberTab(st, page = pages[active]) {
    const tab = currentTab(page, st);
    if (tab) st.tabViews[tab.id] = { scroll: st.scroll, selected: st.selected };
  }
  function restoreTab(st, page = pages[active]) {
    const tab = currentTab(page, st);
    const view = tab ? st.tabViews[tab.id] : null;
    st.scroll = view?.scroll || 0;
    st.selected = view?.selected || 0;
    st.cache = null;
  }
  function switchTab(index) {
    const page = pages[active];
    const st = state();
    if (!page.tabs?.length) return;
    rememberTab(st, page);
    st.tabIndex = (index + page.tabs.length) % page.tabs.length;
    restoreTab(st, page);
    if (typeof page.onTabChange === 'function') page.onTabChange(currentTab(page, st));
    st.version++;
    if (page.loadOnTabChange === true) void load(active, { preserveView: Boolean(st.data) });
    else render();
  }
  function tabLine(page, st, available) {
    const tabs = page.tabs || [];
    const activeTab = currentTab(page, st);
    if (!tabs.length) return null;
    const index = tabs.indexOf(activeTab);
    const labels = tabs.map(tab => clean(tab.label));
    const pillWidths = labels.map(label => width(` ${label} `));
    const totalW = pillWidths.reduce((sum, w) => sum + w, 0) + Math.max(0, labels.length - 1);
    if (totalW <= available) return { text: null, labels, index, start: 0, end: tabs.length };
    let start = index;
    let end = index + 1;
    let used = pillWidths[index] + 4; // reserve room for ‹ and ›
    while (start > 0 || end < tabs.length) {
      let grew = false;
      if (end < tabs.length && used + 1 + pillWidths[end] <= available) {
        used += 1 + pillWidths[end];
        end++;
        grew = true;
      }
      if (start > 0 && used + 1 + pillWidths[start - 1] <= available) {
        used += 1 + pillWidths[start - 1];
        start--;
        grew = true;
      }
      if (!grew) break;
    }
    return { text: null, labels, index, start, end };
  }
  function schedule() { if (!rerender && !closed) rerender = setImmediate(() => { rerender = null; render(); }); }

  function wrapRow(label, inner, indent) {
    const room = Math.max(1, inner - indent);
    return wrap(clean(label), room);
  }

  function rowsFor(page, data, w, st) {
    const tab = currentTab(page, st);
    if (st.cache && st.cache.width === w && st.cache.version === st.version && st.cache.tab === (tab ? tab.id : null)) return st.cache.rows;
    const rows = [];
    const add = (line, kind = 'text', action = null, indent = 2) => rows.push({ line, kind, action, indent });
    const addSpans = (spans, kind = 'text', action = null, indent = 0, extra = null) => rows.push({ spans, kind, action, indent, ...(extra || {}) });
    const clipSpans = (spans, maxWidth) => {
      const out = [];
      let used = 0;
      for (const span of spans || []) {
        if (used >= maxWidth) break;
        const raw = clean(span?.text ?? '');
        if (!raw) continue;
        const part = cut(raw, maxWidth - used);
        if (!part) break;
        out.push({ ...span, text: part });
        used += width(part);
      }
      return { spans: out, used };
    };
    const wrapSpans = (spans, maxWidth) => {
      const limit = Math.max(1, maxWidth);
      const lines = [];
      let current = [];
      let used = 0;
      const pushSpan = (style, ch) => {
        const last = current[current.length - 1];
        if (last && last.fg === style.fg && last.bg === style.bg && last.bold === style.bold && last.deco === style.deco) {
          last.text += ch;
        } else {
          current.push({ fg: style.fg, bg: style.bg, bold: style.bold, deco: style.deco, text: ch });
        }
      };
      for (const span of spans || []) {
        const raw = clean(span?.text ?? '');
        for (const ch of raw) {
          if (ch === '\n') {
            lines.push({ spans: current });
            current = [];
            used = 0;
            continue;
          }
          const w = cw(ch);
          if (used + w > limit && current.length) {
            lines.push({ spans: current });
            current = [];
            used = 0;
          }
          if (w <= limit) {
            pushSpan(span, ch);
            used += w;
          }
        }
      }
      if (current.length || !lines.length) lines.push({ spans: current });
      return lines;
    };
    const addChipBar = (actionList, maxWidth) => {
      const items = (actionList || []).filter(item => item && item.label);
      if (!items.length) return;
      const room = Math.max(12, maxWidth - 2);
      let lineSpans = [];
      let lineChips = [];
      let used = 0;
      const flush = () => {
        if (!lineSpans.length) return;
        const activeChips = lineChips.filter(chip => !chip.disabled && chip.action);
        const rowAction = activeChips.length === 1
          ? activeChips[0].action
          : activeChips.length > 1
            ? { label: '选择操作', run: async ctx => {
              const choice = await ctx.choose('选择操作', activeChips.map((chip, idx) => ({ label: chip.label, value: idx })));
              if (choice !== null && activeChips[choice]?.action?.run) await activeChips[choice].action.run(ctx);
            } }
            : null;
        addSpans(lineSpans, 'text', rowAction, rowAction ? 0 : 2, { chipHits: lineChips });
        lineSpans = [];
        lineChips = [];
        used = 0;
      };
      for (const action of items) {
        const label = clean(action.label);
        const pillText = `[ ${label} ]`;
        const pillW = width(pillText);
        const gapW = lineSpans.length ? 1 : 0;
        if (lineSpans.length && used + gapW + pillW > room) flush();
        const start = lineSpans.length ? used + 1 : 0;
        if (lineSpans.length) {
          lineSpans.push({ text: ' ', fg: 'fg' });
          used += 1;
        }
        const fg = action.disabled ? 'dim' : action.active ? 'rose' : (action.fg || 'fg');
        const bg = action.disabled ? null : action.active ? 'select' : 'raised';
        lineSpans.push({ text: pillText, fg, bg, bold: action.active === true });
        lineChips.push({ start, end: start + pillW - 1, label, disabled: Boolean(action.disabled), action: action.disabled ? null : action });
        used += pillW;
      }
      flush();
    };
    if (page.description) {
      for (const line of wrap(page.description, Math.max(1, w - 2))) add(line, 'mute', null, 1);
    }
    if (st.loading) add('正在加载，请稍候…', 'dim');
    if (st.error) {
      for (const line of wrap(`加载失败：${st.error}。按 r 重试。`, Math.max(1, w - 2))) add(line, 'warning', null, 1);
    }
    if (data) {
      const sections = (Array.isArray(data.sections) ? data.sections : []).filter(section => !tab || !section.tab || section.tab === tab.id);
      const actions = (Array.isArray(data.actions) ? data.actions : []).filter(action => !tab || !action.tab || action.tab === tab.id);
      const pageToolbarActions = actions.filter(action => action.toolbar === 'page');
      const toolbarActions = actions.filter(action => action.toolbar === true);
      const footerActions = actions.filter(action => action.toolbar !== true && action.toolbar !== 'page');
      if (data.pageToolbar === true && pageToolbarActions.length) {
        addSpans([{ text: clean(data.pageToolbarLabel || '筛选与操作'), fg: 'dim', bold: true }], 'heading', null, 0);
        if (data.pageToolbarLayout === 'chips') addChipBar(pageToolbarActions, w);
        else for (const action of pageToolbarActions) add(action.label, action.disabled ? 'dim' : 'text', action.disabled ? null : action, 0);
      }
      let first = true;
      for (const section of sections) {
        if (!first) add('', 'text', null, 0);
        first = false;
        if (section.title) addSpans([
          { text: '▎ ', fg: 'rose', bold: true },
          { text: clean(section.title), fg: 'fg', bold: true },
          ...(section.badge ? [{ text: `  ${clean(section.badge)}`, fg: 'mute' }] : []),
        ], 'heading', null, 0);
        if (section.description) {
          for (const line of wrap(section.description, Math.max(1, w - 4))) add(line, 'mute', null, 2);
        }
        const renderSectionToolbar = () => {
          const sectionActions = Array.isArray(section.actions) ? section.actions : [];
          if (section.toolbar === true && toolbarActions.length || sectionActions.length) {
            const sectionToolbarActions = section.toolbar === true ? toolbarActions : [];
            if (sectionToolbarActions.length || sectionActions.length) {
              if (section.toolbarLabel || !section.title) {
                addSpans([{ text: clean(section.toolbarLabel || '常用操作'), fg: 'dim', bold: true }], 'heading', null, 0);
              }
              const combinedActions = [...sectionToolbarActions, ...sectionActions];
              if (section.actionLayout === 'chips') addChipBar(combinedActions, w);
              else for (const action of combinedActions) add(action.label, action.disabled ? 'dim' : 'text', action.disabled ? null : action, 0);
            }
          }
        };
        if (section.toolbarBeforeCards && !section.actionsAfterRows) renderSectionToolbar();
        const cards = Array.isArray(section.cards) ? section.cards : [];
        if (cards.length) {
          const count = Number(section.cardColumns) || (w >= 116 ? 3 : w >= 68 ? 2 : 1);
          const cardSegments = [];
          let currentCards = [];
          for (const card of cards) {
            if (card && (card.isGroupHeader || (!card.detail && !card.lines && card.value === undefined && Array.isArray(card.spans)))) {
              if (currentCards.length) { cardSegments.push({ type: 'cards', items: currentCards }); currentCards = []; }
              cardSegments.push({ type: 'header', item: card });
            } else {
              currentCards.push(card);
            }
          }
          if (currentCards.length) cardSegments.push({ type: 'cards', items: currentCards });
          for (const segment of cardSegments) {
            if (segment.type === 'header') {
              addSpans(segment.item.spans, 'heading', null, 2);
              continue;
            }
            const segCards = segment.items;
            for (let start = 0; start < segCards.length; start += count) {
              if (start > 0) add('', 'text', null, 0);
              const group = segCards.slice(start, start + count);
            const gap = 2;
            const colsCount = section.fixedCardColumns ? Math.max(count, group.length) : group.length;
            const cell = Math.max(8, Math.floor((w - 2 - 2 * colsCount - gap * (colsCount - 1)) / colsCount));
            const innerCardW = Math.max(1, cell - 4);
            const details = [];
            const groupActions = group.map(card => (typeof card.run === 'function' ? { label: clean(card.label) || '卡片', run: ctx => card.run(ctx) } : null));
            group.forEach((card, index) => {
              const borderFg = card.borderFg === 'danger' ? 'danger' : card.active ? 'rose' : 'line';
              let titleRows;
              if (Array.isArray(card.titleSpans) && card.titleSpans.length) {
                titleRows = [{ spans: clipSpans(card.titleSpans, innerCardW).spans }];
              } else {
                const label = clean(text(card.label));
                const value = clean(text(card.value));
                const labelWidth = Math.max(6, Math.min(cell - 3, width(label)));
                const shortLabel = cut(label, labelWidth);
                const labelLine = wrap(`${shortLabel}  ${cut(value, Math.max(1, cell - width(shortLabel) - 2))}`, innerCardW);
                titleRows = labelLine.map(line => ({ spans: [{ text: line, fg: 'rose', bold: true }] }));
              }
              let bodyRows;
              if (Array.isArray(card.lines) && card.lines.length) {
                bodyRows = [];
                for (const entry of card.lines) {
                  if (entry && Array.isArray(entry.spans)) {
                    if (entry.wrap === true) bodyRows.push(...wrapSpans(entry.spans, innerCardW));
                    else bodyRows.push({ spans: clipSpans(entry.spans, innerCardW).spans });
                  } else {
                    for (const line of wrap(text(entry), innerCardW)) bodyRows.push({ spans: [{ text: line, fg: 'mute' }] });
                  }
                }
              } else {
                bodyRows = wrap(text(card.detail), innerCardW).map(line => ({ spans: [{ text: line, fg: 'mute' }] }));
              }
              details.push({ card, borderFg, action: groupActions[index], titleRows, bodyRows });
            });
            const cardHeight = Math.max(1, ...details.map(item => item.titleRows.length + item.bodyRows.length));
            const borderTop = [];
            details.forEach((item, index) => { if (index) borderTop.push({ text: '  ', fg: 'fg', bg: 'bg' }); borderTop.push({ text: '╭' + '─'.repeat(Math.max(1, cell)) + '╮', fg: item.borderFg, bg: 'bg' }); });
            addSpans(borderTop, 'muted', null, 2, { baseBg: 'bg' });
            const cardHits = [];
            let offsetX = 0;
            details.forEach((item, index) => {
              if (index) offsetX += gap;
              if (item.action) cardHits.push({ start: offsetX, end: offsetX + cell + 1, action: item.action });
              offsetX += cell + 2;
            });
            const clickableActions = details.map(item => item.action).filter(Boolean);
            const groupAction = clickableActions.length ? {
              label: clickableActions.map(item => item.label).join(' / '),
              run: async ctx => {
                const index = clickableActions.length === 1 ? 0 : await ctx.choose(section.cardPickTitle || '选择卡片', clickableActions.map((action, cardIndex) => ({ label: action.label, value: cardIndex })));
                if (index !== null && index !== undefined) await clickableActions[index].run(ctx);
              },
            } : null;
            for (let line = 0; line < cardHeight; line++) {
              const cardSpans = [];
              details.forEach((item, index) => {
                if (index) cardSpans.push({ text: '  ', fg: 'fg', bg: 'bg' });
                const titleCount = item.titleRows.length;
                const rowSpec = line < titleCount ? item.titleRows[line] : item.bodyRows[line - titleCount];
                const clipped = clipSpans(rowSpec ? rowSpec.spans : [], innerCardW);
                const raisedSpans = clipped.spans.map(span => ({ ...span, bg: span.bg || 'raised' }));
                cardSpans.push({ text: '│  ', fg: item.borderFg, bg: 'raised' }, ...raisedSpans);
                cardSpans.push({ text: ' '.repeat(Math.max(0, innerCardW - clipped.used)), fg: 'fg', bg: 'raised' }, { text: '  │', fg: item.borderFg, bg: 'raised' });
              });
              addSpans(cardSpans, line === 0 ? 'heading' : 'muted', line === 0 ? groupAction : null, 2, { baseBg: 'bg', ...(cardHits.length ? { cardHits } : null) });
            }
            const bottomSpans = [];
            details.forEach((item, index) => {
              if (index) bottomSpans.push({ text: '  ', fg: 'fg', bg: 'bg' });
              bottomSpans.push({ text: '╰' + '─'.repeat(Math.max(1, cell)) + '╯', fg: item.borderFg, bg: 'bg' });
            });
              addSpans(bottomSpans, 'muted', null, 2, { baseBg: 'bg' });
            }
          }
        }
        if (!section.toolbarBeforeCards && !section.actionsAfterRows) renderSectionToolbar();
        const columns = Array.isArray(section.columns) ? section.columns : [];
        if (!section.hideRows && columns.length && w >= (Number(section.tableMinWidth) || 92)) {
          const gap = 1;
          const widths = columns.map(column => Math.max(1, Math.floor((w - gap * (columns.length - 1)) * (Number(column.ratio) || 1 / columns.length))));
          let remaining = w - gap * (columns.length - 1) - widths.reduce((sum, value) => sum + value, 0);
          for (let index = 0; remaining > 0; index = (index + 1) % widths.length, remaining--) widths[index]++;
          const heading = [];
          columns.forEach((column, index) => { if (index) heading.push({ text: ' '.repeat(gap), fg: 'fg' }); heading.push({ text: pad(cut(column.label, widths[index]), widths[index]), fg: 'dim', bold: true }); });
          addSpans(heading, 'heading', null, 0, { baseBg: 'raised' });
          addSpans([{ text: '─'.repeat(Math.max(1, w)), fg: 'line' }], 'muted', null, 0);
        }
        const sectionRows = section.hideRows ? [] : (Array.isArray(section.rows) ? section.rows : []);
        if (section.rowLayout === 'chips' && sectionRows.length) {
          addChipBar(sectionRows, w);
        } else for (const entry of sectionRows) {
          const row = typeof entry === 'string' ? { label: entry } : entry;
          if (!row || row.hidden) continue;
          const action = typeof row.run === 'function' && !row.disabled ? row : null;
          if (!columns.length) {
            if (Array.isArray(row.spans) && row.spans.length) {
              const indent = action ? 0 : (row.indent ?? 2);
              const wrapped = row.chipHits ? [{ spans: row.spans }] : wrapSpans(row.spans, Math.max(1, w - (action ? 2 : indent)));
              wrapped.forEach((line, index) => addSpans(line.spans, row.kind || 'text', index === 0 ? action : null, index === 0 ? indent : 2, index === 0 && row.chipHits ? { chipHits: row.chipHits } : null));
            } else {
              const lines = wrapRow(row.label || '', w, 2);
              lines.forEach((line, index) => add(line, 'text', index === 0 ? action : null, action ? 0 : 2));
            }
          } else if (w >= (Number(section.tableMinWidth) || 92) && row.cells) {
            const gap = 1;
            const widths = columns.map(column => Math.max(1, Math.floor((w - gap * (columns.length - 1)) * (Number(column.ratio) || 1 / columns.length))));
            let remaining = w - gap * (columns.length - 1) - widths.reduce((sum, value) => sum + value, 0);
            for (let index = 0; remaining > 0; index = (index + 1) % widths.length, remaining--) widths[index]++;
            const spans = [];
            columns.forEach((column, index) => {
              if (index) spans.push({ text: ' '.repeat(gap), fg: 'fg' });
              const fg = row.cellColors?.[column.key] || (index === 0 ? 'fg' : 'mute');
              spans.push({ text: pad(cut(clean(text(row.cells[column.key] ?? '—')), widths[index]), widths[index]), fg, bold: index === 0 });
            });
            addSpans(spans, 'text', action, 0);
          } else if (row.cells) {
            const primaryValue = row.label || clean(text(row.cells[columns[0].key] || ''));
            addSpans([
              { text: `${columns[0].label}：`, fg: 'dim' },
              { text: primaryValue, fg: row.cellColors?.[columns[0].key] || 'fg', bold: true },
            ], 'text', action, action ? 0 : 2);
            const detailSpans = [];
            for (const column of columns.slice(1)) {
              const value = row.cells[column.key];
              if (value === undefined || value === null || value === '') continue;
              if (detailSpans.length) detailSpans.push({ text: ' · ', fg: 'line' });
              detailSpans.push({ text: `${column.label}：`, fg: 'dim' });
              detailSpans.push({ text: clean(text(value)), fg: row.cellColors?.[column.key] || 'mute' });
            }
            if (detailSpans.length) {
              for (const line of wrapSpans(detailSpans, Math.max(1, w - 6))) addSpans(line.spans, 'mute', null, 4);
            }
          } else {
            const lines = wrapRow(row.label || '', w, 2);
            lines.forEach((line, index) => add(line, 'text', index === 0 ? action : null, action ? 0 : 2));
          }
          if (row.detail && !row.hideDetail) for (const line of wrap(text(row.detail), Math.max(1, w - 6))) add(line, 'mute', null, 4);
        }
        if (section.actionsAfterRows) renderSectionToolbar();
      }
      const visibleFooterActions = footerActions.filter(action => action && action.label && clean(action.label) !== '刷新');
      if (visibleFooterActions.length) {
        if (!first) add('', 'text', null, 0);
        addSpans([{ text: '更多操作', fg: 'dim', bold: true }], 'heading', null, 0);
        for (const action of visibleFooterActions) {
          add(action.label, action.disabled ? 'dim' : 'text', action.disabled ? null : action, 0);
        }
      }
    }
    if (!data && !st.loading && !st.error) add('尚无数据。', 'mute');
    st.cache = { width: w, version: st.version, tab: tab ? tab.id : null, rows };
    return rows;
  }

  function paintSpans(spans, available, painter, baseBg, forcedBg = null, forcedBold = false) {
    let used = 0;
    let out = '';
    const positions = [];
    let runText = '';
    let runStyle = null;
    const flushRun = () => {
      if (!runText) return;
      out += painter(runText, runStyle.fg, runStyle.bg, runStyle.bold, runStyle.deco);
      runText = '';
      runStyle = null;
    };
    for (const span of spans) {
      if (used >= available) break;
      const value = cut(clean(span.text ?? ''), available - used);
      if (!value) continue;
      const fg = span.fg || 'fg';
      const bg = forcedBg || span.bg || baseBg;
      const bold = forcedBold || span.bold === true;
      const deco = span.deco || '';
      positions.push({ start: used, end: used + width(value) - 1, span });
      if (runStyle && runStyle.fg === fg && runStyle.bg === bg && runStyle.bold === bold && runStyle.deco === deco) {
        runText += value;
      } else {
        flushRun();
        runStyle = { fg, bg, bold, deco };
        runText = value;
      }
      used += width(value);
    }
    flushRun();
    if (used < available) out += painter(' '.repeat(available - used), 'fg', forcedBg || baseBg);
    return { text: out, positions };
  }

  function sidebarFooterInfo() {
    const footer = typeof sidebarFooter === 'function' ? sidebarFooter() : null;
    const list = Array.isArray(footer) ? footer : [];
    return {
      name: clean(list[0] || 'local'),
      status: clean(list[1] || (authenticated ? '已连接' : '未登录')),
      profile: clean(list[2] || list[0] || 'local'),
    };
  }
  function connectionProfile() {
    return sidebarFooterInfo().profile;
  }

  function headerChunks(innerW, page) {
    const right = typeof headerRight === 'function' ? clean(headerRight() || '') : (authenticated ? '已连接' : '连接中');
    const rightW = Math.min(width(right), Math.max(0, Math.floor(innerW / 2)));
    const leftW = Math.max(0, innerW - rightW - (rightW ? 1 : 0));
    const spans = [];
    if (hit.compact) {
      spans.push({ text: '☰ 菜单', fg: 'rose', bold: true, action: 'menu' });
      spans.push({ text: '  ', fg: 'mute' });
    }
    spans.push({ text: page.label, fg: 'fg', bold: true });
    if (!hit.compact) {
      spans.push({ text: '  ·  ', fg: 'mute' });
      spans.push({ text: connectionProfile(), fg: 'sage' });
    }
    return { spans, leftW, right, rightW };
  }

  function render() {
    if (closed) return;
    ensureAreaAccess();
    if (rerender) { clearImmediate(rerender); rerender = null; }
    const cols = Math.max(1, output.columns || 80);
    const height = Math.max(1, output.rows || 24);
    const st = state();
    const page = pages[active];
    const side = cols >= 100 && height >= 18 ? 28 : 0;
    const compact = side === 0;
    const mainX = side;
    const mainW = Math.max(1, cols - side - (side ? 1 : 0));
    const padding = mainW >= 60 ? 2 : Math.max(1, Math.min(2, Math.floor(mainW / 20)));
    const innerX = mainX + padding;
    const innerW = Math.max(1, mainW - padding * 2);
    const contentStartX = side + (side ? 1 : 0) + padding + 1;
    const dimBackground = Boolean(modal);
    const ui = dimBackground ? theme.dimmed : paint;
    hit = { cols, height, compact, side, innerX, innerW, contentStartX, rows: [], tabSpans: [], modal: null, footer: {}, sidebarFooter: null };

    const lines = Array.from({ length: height }, () => ui(' '.repeat(cols), 'fg', 'bg'));
    function fillAnsi(styled, target) {
      const missing = Math.max(0, target - width(clean(styled)));
      return styled + ui(' '.repeat(missing), 'fg', 'bg');
    }
    function put(lineIndex, left, right) {
      if (lineIndex < 0 || lineIndex >= height) return;
      const rightText = fillAnsi(right || '', Math.max(0, cols - (side || 0) - (side ? 1 : 0)));
      if (!side) { lines[lineIndex] = rightText; return; }
      const leftText = (left || '') + ui(' '.repeat(Math.max(0, side - width(clean(left || '')))), 'fg', 'raised');
      lines[lineIndex] = leftText + ui('│', 'line', 'raised') + rightText;
    }
    function sidebarLine(lineIndex) {
      if (!side) return '';
      const bg = 'raised';
      const fill = styled => styled + ui(' '.repeat(Math.max(0, side - width(clean(styled)))), 'fg', bg);
      if (lineIndex === 0) {
        const badge = typeof editionBadge === 'function' ? clean(editionBadge() || '') : clean(editionBadge || '');
        const brand = ui('  ✦ ', 'rose', bg, true) + ui(cut(clean(title), Math.max(4, side - 6)), 'fg', bg, true);
        const badgeText = badge ? ui(` ${cut(badge, Math.max(1, side - 6 - width(clean(title))))}`, 'amber', bg) : '';
        return fill(brand + badgeText);
      }
      if (lineIndex === 1) return fill(ui(`  ${'─'.repeat(Math.max(1, side - 4))}`, 'line', bg));
      const entry = sidebarLines()[lineIndex - 2];
      if (entry) {
        if (entry.type === 'spacer') return fill('');
        if (entry.type === 'divider') return fill(ui(`  ${'─'.repeat(Math.max(1, side - 4))}`, 'line', bg));
        if (entry.type === 'group') return fill(ui(`  ${cut(clean(entry.label), Math.max(1, side - 3))}`, 'mute', bg));
        const on = entry.type === 'area' ? entry.id === activeArea : entry.index === active;
        const icon = entry.type === 'area' ? (entry.id === 'admin' ? '◆' : '◉') : navIconFor(navIcons, entry.page);
        const raw = entry.type === 'area' ? `${on ? '›' : ' '} ${entry.label}` : `${icon} ${entry.page.label}`;
        const label = cut(clean(raw), Math.max(1, side - 3));
        // Web navigation: the current item is a tinted pill with primary-coloured, semi-bold text.
        return on
          ? ui(pad(` ${label}`, side - 1), 'rose', 'select', true) + ui(' ', 'fg', bg)
          : fill(ui(`  ${label}`, 'dim', bg));
      }
      const info = sidebarFooterInfo();
      if (lineIndex === height - 3) return fill(ui(`  ${'─'.repeat(Math.max(1, side - 4))}`, 'line', bg));
      if (lineIndex === height - 2) {
        const suffix = typeof onAccountClick === 'function' ? ' ⌄' : '';
        const nameText = cut(info.name, Math.max(1, side - 5 - width(suffix)));
        return fill(ui(`  ◉ ${nameText}`, 'fg', bg, true) + (suffix ? ui(suffix, 'rose', bg, true) : ''));
      }
      if (lineIndex === height - 1) {
        const tone = /未登录|未连接/.test(info.status) ? 'mute' : /受限|失败/.test(info.status) ? 'amber' : 'sage';
        return fill(ui(`  ● ${cut(info.status, Math.max(1, side - 5))}`, tone, bg));
      }
      return fill('');
    }
    function sidebarLines() {
      const groups = Array.isArray(navGroups) && navGroups.length
        ? groupsForArea(areaById(activeArea)).filter(group => !group.hidden)
        : [{ id: 'all', label: '', pages: pages.map(page => page.id) }];
      const entries = [];
      if (Array.isArray(navAreas) && navAreas.length) {
        const areas = visibleAreas();
        entries.push(...areas.map(area => ({ type: 'area', id: area.id, label: area.label })));
        if (areas.length > 1) entries.push({ type: 'divider', id: 'divider:areas' });
      }
      const activeAreaConfig = areaById(activeArea);
      for (const group of groups) {
        const members = pageIndexesForIds(group.pages).map(index => ({ page: pages[index], index }));
        if (!members.length) continue;
        if (group.label && group.label !== activeAreaConfig?.label) {
          if (entries.length && entries.at(-1)?.type !== 'divider') entries.push({ type: 'spacer', id: `spacer:${group.id}` });
          entries.push({ type: 'group', id: `group:${group.id}`, label: group.label });
        }
        entries.push(...members.map(entry => ({ type: 'page', ...entry })));
      }
      const room = Math.max(1, height - 7);
      const activeEntry = entries.findIndex(entry => entry.type === 'page' && entry.index === active);
      let start = Math.max(0, activeEntry - room + 1);
      if (activeEntry >= 0 && start > 0 && entries[start - 1]?.type === 'group') start--;
      navHitEntries = entries.slice(start, start + room);
      return navHitEntries;
    }


    const header = headerChunks(innerW, page);
    const headerSpans = paintSpans(header.spans, header.leftW, ui, 'bg');
    let headerLine = headerSpans.text;
    if (header.rightW) {
      headerLine += ui(' ', 'fg', 'bg');
      headerLine += ui(pad(header.right, header.rightW), 'sage', 'bg');
    }
    if (compact && headerSpans.positions.length) {
      const menu = headerSpans.positions.find(item => item.span && item.span.action === 'menu');
      if (menu) hit.menu = { start: innerX + menu.start + 1, end: innerX + menu.end + 1, y: 1 };
    }
    const leftPad = ui(' '.repeat(padding), 'fg', 'bg');
    if (side) {
      if (typeof onAccountClick === 'function') {
        hit.sidebarFooter = { start: 1, end: side, yMin: Math.max(1, height - 1), yMax: height };
      }
      const nav = sidebarLines();
      nav.forEach((entry, offset) => {
        const lineIndex = 2 + offset;
        if (lineIndex < height - 2 && entry.type === 'page') hit.rows.push({ y: lineIndex + 1, type: 'page', index: entry.index });
        else if (lineIndex < height - 2 && entry.type === 'area') hit.rows.push({ y: lineIndex + 1, type: 'area', areaId: entry.id });
      });
    }
    put(0, sidebarLine(0), leftPad + headerLine + leftPad);
    put(1, sidebarLine(1), leftPad + ui('─'.repeat(innerW), 'line', 'bg') + leftPad);

    let contentStart = 2;
    if (compactMenu) {
      const nav = sidebarLines();
      for (let i = contentStart; i < height - 2; i++) {
        const entry = nav[i - contentStart];
        const menuPage = entry && entry.type === 'page' ? entry.page : null;
        const menuEntryIndex = i - contentStart;
        const selected = compactMenu && compactMenuIndex === menuEntryIndex;
        const selectedArea = Boolean(entry && entry.type === 'area' && entry.id === activeArea);
        const selectedPage = Boolean(entry && entry.type === 'page' && entry.index === active);
        const label = !entry || entry.type === 'spacer' ? '' : entry.type === 'divider' ? '─'.repeat(Math.min(18, innerW)) : entry.type === 'group' ? entry.label : entry.type === 'area' ? `${selectedArea ? '›' : ' '} ${entry.label}` : `${selectedPage ? '›' : ' '} ${menuPage.label}`;
        const textLine = pad(label, innerW);
        put(i, sidebarLine(i), leftPad + ui(textLine, selected ? 'rose' : entry?.type === 'group' ? 'sage' : 'dim', selected ? 'select' : 'bg', selected) + leftPad);
        if (menuPage) hit.rows.push({ y: i + 1, type: 'page', index: entry.index });
        else if (entry?.type === 'area') hit.rows.push({ y: i + 1, type: 'area', areaId: entry.id });
      }
    } else {
      const tabs = tabLine(page, st, innerW);
      if (tabs) {
        // Web tabs: a pill-shaped segmented control whose current segment is a tinted droplet.
        const visibleTabs = tabs.labels.slice(tabs.start, tabs.end);
        const spans = [
          ...(tabs.start > 0 ? [{ text: '‹ ', fg: 'rose', bg: 'bg', bold: true, tab: Math.max(0, tabs.index - 1) }] : []),
          ...visibleTabs.flatMap((label, offset) => {
            const tabIdx = tabs.start + offset;
            const current = tabIdx === tabs.index;
            const pill = { text: ` ${label} `, fg: current ? 'rose' : 'dim', bg: current ? 'select' : 'raised', bold: current, tab: tabIdx };
            return offset < visibleTabs.length - 1 ? [pill, { text: ' ', fg: 'mute', bg: 'bg' }] : [pill];
          }),
          ...(tabs.end < tabs.labels.length ? [{ text: ' ›', fg: 'rose', bg: 'bg', bold: true, tab: Math.min(tabs.labels.length - 1, tabs.index + 1) }] : []),
        ];
        const painted = paintSpans(spans, innerW, ui, 'bg');
        for (const pos of painted.positions) {
          if (pos.span.tab !== undefined) hit.tabSpans.push({ start: innerX + pos.start + 1, end: innerX + pos.end + 1, index: pos.span.tab });
        }
        put(contentStart, sidebarLine(contentStart), leftPad + painted.text + leftPad);
        put(contentStart + 1, sidebarLine(contentStart + 1), leftPad + ui('─'.repeat(innerW), 'line', 'bg') + leftPad);
        contentStart += 2;
      }
      const body = Math.max(0, height - 2 - contentStart);
      const list = rowsFor(page, st.data, innerW, st);
      const maxScroll = Math.max(0, list.length - body);
      st.scroll = Math.max(0, Math.min(st.scroll, maxScroll));
      if (focus === 'content' && !list[st.selected]?.action) {
        const first = list.findIndex(row => row.action);
        if (first >= 0) st.selected = first;
      }
      const start = st.scroll;
      const hasScrollbar = list.length > body && body > 0 && padding >= 1;
      const thumbSize = hasScrollbar ? Math.max(1, Math.round((body / list.length) * body)) : 0;
      const thumbStart = hasScrollbar && maxScroll > 0 ? Math.round((start / maxScroll) * Math.max(0, body - thumbSize)) : 0;
      for (let i = 0; i < body; i++) {
        const row = list[start + i];
        let content = '';
        if (row) {
          const chosen = focus === 'content' && st.selected === start + i && row.action;
          const indent = row.action ? 0 : (row.indent ?? 2);
          const prefix = row.action ? (chosen ? '❯ ' : '  ') : ' '.repeat(indent);
          const surface = row.baseBg ? (chosen ? 'select' : row.baseBg) : (chosen && !row.chipHits ? 'select' : 'bg');
          let bodySpans = rowSpans(row);
          if (chosen && Array.isArray(row.chipHits) && row.chipHits.length) {
            const activeChips = row.chipHits.filter(chip => !chip.disabled && chip.action);
            const targetChip = activeChips[Math.min(st.subSelected || 0, Math.max(0, activeChips.length - 1))];
            if (targetChip) {
              bodySpans = bodySpans.map(span => (
                span.text === `[ ${targetChip.label} ]`
                  ? { ...span, fg: 'bg', bg: 'rose', bold: true }
                  : span
              ));
            }
          }
          const spans = [{ text: prefix, fg: row.action ? 'rose' : 'fg', bg: row.baseBg ? 'bg' : undefined }, ...bodySpans];
          const painted = paintSpans(spans, innerW, ui, surface, chosen && !row.baseBg && !row.chipHits ? 'select' : null);
          content = painted.text;
          if (row.action || row.cardHits) hit.rows.push({
            y: contentStart + i + 1, type: 'action', index: start + i, start: innerX + 1, end: innerX + innerW,
            cardHits: row.cardHits, chipHits: row.chipHits, prefixWidth: width(prefix),
          });
        } else {
          content = ui(' '.repeat(innerW), 'fg', 'bg');
        }
        const rightPad = hasScrollbar
          ? ui(' '.repeat(Math.max(0, padding - 1)), 'fg', 'bg') + ui(i >= thumbStart && i < thumbStart + thumbSize ? '┃' : '│', i >= thumbStart && i < thumbStart + thumbSize ? 'rose' : 'line', 'bg')
          : leftPad;
        put(contentStart + i, sidebarLine(contentStart + i), leftPad + content + rightPad);
      }
      hit.contentRange = { start: contentStart, end: contentStart + body - 1, height: body };
    }

    const activeBusy = Boolean(st.loading || st.refreshing || (busy && !modal));
    syncSpinner(activeBusy);
    const spin = SPINNER_FRAMES[spinnerFrame];
    const pageStatus = st.data?.status ? text(st.data.status) : '';
    const info = st.loading ? `${spin} 正在加载…` : st.refreshing ? `${spin} 正在刷新…` : (busy && !modal) ? `${spin} ${status || '正在处理…'}` : (modal && status === '正在处理…') ? (authenticated ? '已连接' : '') : status;
    const statusText = [info, pageStatus].filter(Boolean).join('  ·  ');
    const visibleStatus = cut(clean(statusText), innerW);
    put(height - 2, sidebarLine(height - 2), leftPad + ui(pad(visibleStatus, innerW), 'mute', 'bg') + leftPad);
    const hint = (key, label, action) => [
      { text: key, fg: 'rose', bold: true, action },
      { text: ` ${label}`, fg: 'mute', action },
    ];
    const hints = [
      ...hint('↑↓', '子页'),
      ...(visibleAreas().length > 1 ? hint('  ←→', visibleAreas().map(area => area.label).join('/')) : []),
      ...(page.tabs?.length ? hint('  Tab', '子页标签') : []),
      ...hint('  Enter', '打开'),
      ...hint('  r', '刷新', 'refresh'),
      ...hint('  s', '服务', 'service'),
      ...hint('  q', '退出', 'quit'),
    ];
    const hintLine = paintSpans(hints, innerW, ui, 'bg');
    // A hint is painted as several spans (key + label); keep one hit range per action.
    const markFooter = (name, pos) => {
      const start = innerX + pos.start + 1;
      const end = innerX + pos.end + 1;
      const prev = hit.footer[name];
      hit.footer[name] = prev ? { start: Math.min(prev.start, start), end: Math.max(prev.end, end) } : { start, end };
    };
    for (const pos of hintLine.positions) {
      if (pos.span.action === 'refresh' || pos.span.action === 'service' || pos.span.action === 'quit') markFooter(pos.span.action, pos);
    }
    put(height - 1, sidebarLine(height - 1), leftPad + hintLine.text + leftPad);

    let overlay = '';
    let cursor = '\x1b[?25l';
    if (modal) {
      const rendered = renderDialog(cols, height);
      overlay = rendered.overlay;
      if (rendered.cursor) cursor = rendered.cursor;
    }
    output.write('\x1b[?2026h\x1b[?25l\x1b[H' + lines.join('\r\n') + '\x1b[J' + overlay + cursor + '\x1b[?2026l');
    if (activeAreaFallbackNeedsLoad) {
      activeAreaFallbackNeedsLoad = false;
      const fallbackIndex = active;
      setImmediate(() => { if (!closed) void load(fallbackIndex); });
    }
  }

  function dialogGeometry(cols, height) {
    const preferred = modal.width || (modal.type === 'show' ? 72 : modal.type === 'form' ? 66 : 62);
    const width = modal.fullscreen ? Math.max(20, cols - 2) : Math.min(Math.max(24, preferred), Math.max(24, cols - 4));
    let desired = modal.height || 10;
    if (modal.type === 'choose') desired = Math.max(9, 6 + Math.min(10, Array.isArray(modal.options) ? modal.options.length : 0) + Math.min(5, wrap(modal.description || '', Math.max(1, width - 6)).length));
    else if (modal.type === 'form') desired = Math.max(10, 8 + (modal.fields?.length || 0) * 2);
    else if (modal.type === 'input') desired = 9;
    else if (modal.type === 'confirm') desired = 9;
    else if (modal.type === 'show') desired = 13;
    const dialogHeight = modal.minimized ? 3 : (modal.fullscreen ? Math.max(5, height - 2) : Math.min(Math.max(7, desired), Math.max(7, height - 2)));
    const left = Math.max(1, Math.floor((cols - width) / 2) + 1);
    const top = Math.max(1, Math.floor((height - dialogHeight) / 2) + 1);
    return { left, top, width, height: dialogHeight, innerW: Math.max(1, width - 4), bodyH: Math.max(0, dialogHeight - 4) };
  }

  function dialogRow(geometry, row, spans, bg = 'raised', forceBold = false) {
    const painted = paintSpans(spans, geometry.innerW, paint, bg, null, forceBold);
    return paint('│', 'line', 'bg') + painted.text + paint('│', 'line', 'bg');
  }

  function renderDialog(cols, height) {
    const geometry = dialogGeometry(cols, height);
    const { left, top, width: boxWidth, height: dialogHeight, innerW, bodyH } = geometry;
    hit.modal = {
      left, top, width: boxWidth, height: dialogHeight, innerW,
      trafficLights: [], hintButtons: [], optionRows: [], fieldRows: [], inputRow: null, inputStart: null, inputView: null,
    };
    const rows = Array.from({ length: dialogHeight }, () => '');
    rows[0] = paint(`╭${'─'.repeat(Math.max(0, boxWidth - 2))}╮`, 'line', 'raised');
    rows[dialogHeight - 1] = paint(`╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯`, 'line', 'raised');
    const titleDots = [['●', 'danger', 'close'], ['●', 'amber', 'minimize'], ['●', 'sage', 'fullscreen']];
    const titleSpans = [{ text: ' ', fg: 'fg' }];
    const dotXs = [];
    titleDots.forEach(([glyph, color, action], index) => {
      if (index) titleSpans.push({ text: ' ', fg: 'fg' });
      dotXs.push(2 + index * 2);
      titleSpans.push({ text: glyph, fg: color, action });
    });
    titleSpans.push({ text: '  ', fg: 'fg' });
    titleSpans.push({ text: cut(clean(modal.title || ''), Math.max(0, innerW - 9)), fg: 'dim' });
    rows[1] = dialogRow(geometry, 1, titleSpans, 'raised');
    dotXs.forEach((x, index) => {
      hit.modal.trafficLights.push({ start: left + x, end: left + x + 1, y: top + 1, action: titleDots[index][2] });
    });
    for (let i = 2; i < dialogHeight - 1; i++) rows[i] = dialogRow(geometry, i, [{ text: '', fg: 'fg' }], 'raised');

    if (modal.minimized) {
      return {
        overlay: rows.map((line, index) => `\x1b[${top + index};${left}H${line}`).join(''),
        cursor: null,
      };
    }

    const bodyX = left + 1;
    const bodyY = top + 2;
    let rowIndex = 0;
    const descriptionLines = wrap(clean(modal.description || ''), innerW);
    const putBody = (spans, bg = 'raised') => {
      if (rowIndex >= bodyH) return false;
      rows[2 + rowIndex] = dialogRow(geometry, 2 + rowIndex, spans, bg);
      rowIndex++;
      return true;
    };
    if (descriptionLines.some(line => line)) {
      for (const line of descriptionLines) {
        if (!putBody([{ text: line, fg: 'dim' }])) break;
      }
      if (modal.type !== 'show') putBody([{ text: '', fg: 'fg' }]);
    }

    let cursor = null;
    if (modal.type === 'choose') {
      const options = Array.isArray(modal.options) ? modal.options : [];
      const available = Math.max(1, bodyH - rowIndex);
      modal.scroll = Math.max(0, Math.min(modal.scroll, Math.max(0, options.length - available)));
      if (modal.selected < modal.scroll) modal.scroll = modal.selected;
      if (modal.selected >= modal.scroll + available) modal.scroll = modal.selected - available + 1;
      for (let i = modal.scroll; i < Math.min(options.length, modal.scroll + available); i++) {
        const selected = i === modal.selected;
        const label = clean(options[i].label || options[i].value || '');
        if (!putBody([{ text: selected ? '❯ ' : '  ', fg: 'rose' }, { text: cut(label, innerW - 2), fg: selected ? 'fg' : 'dim', bold: selected }], selected ? 'select' : 'raised')) break;
        hit.modal.optionRows.push({ y: bodyY + rowIndex - 1, index: i });
      }
    } else if (modal.type === 'input') {
      const shown = modal.secret ? '•'.repeat([...modal.value].length) : modal.value;
      hit.modal.inputView = inputView(shown, modal.position, Math.max(1, innerW - 3));
      if (putBody([{ text: '❯ ', fg: 'rose' }, { text: hit.modal.inputView.text, fg: 'fg' }], 'bg')) {
        hit.modal.inputRow = bodyY + rowIndex - 1;
        hit.modal.inputStart = bodyX + 2;
        cursor = `\x1b[${hit.modal.inputRow};${bodyX + 2 + hit.modal.inputView.caret}H\x1b[?25h`;
      }
    } else if (modal.type === 'form') {
      const fields = Array.isArray(modal.fields) ? modal.fields : [];
      const fieldStart = rowIndex;
      const availableRows = Math.max(1, bodyH - fieldStart);
      const selectedLine = Math.max(0, modal.selected) * 2;
      modal.scroll = Math.max(0, Math.min(modal.scroll, Math.max(0, fields.length * 2 - availableRows)));
      if (selectedLine < modal.scroll) modal.scroll = selectedLine;
      if (selectedLine >= modal.scroll + availableRows) modal.scroll = selectedLine - availableRows + 2;
      let fieldRows = 0;
      for (let index = 0; index < fields.length; index++) {
        const field = fields[index];
        if (fieldRows >= availableRows) break;
        const selected = index === modal.selected;
        const label = clean(field.label || field.name || '');
        if (!putBody([{ text: selected ? '❯ ' : '  ', fg: 'rose' }, { text: cut(label, innerW - 2), fg: selected ? 'fg' : 'dim', bold: selected }], selected ? 'select' : 'raised')) break;
        hit.modal.fieldRows.push({ y: bodyY + rowIndex - 1, index, kind: 'label' });
        fieldRows++;
        if (fieldRows >= availableRows) break;
        const raw = modal.values[index];
        const shown = field.secret ? '•'.repeat([...String(raw)].length)
          : field.type === 'boolean' ? (raw ? '(•) 是' : '( ) 否')
            : field.options ? (field.options.find(option => option.value === raw)?.label ?? String(raw))
              : String(raw);
        const prefix = field.options || field.type === 'boolean' ? '  ' : '    ';
        if (!putBody([{ text: prefix, fg: 'fg' }, { text: cut(shown, Math.max(1, innerW - width(prefix))), fg: 'fg' }], selected ? 'select' : 'raised')) break;
        hit.modal.fieldRows.push({ y: bodyY + rowIndex - 1, index, kind: 'value' });
        fieldRows++;
        if (selected && !field.options && field.type !== 'boolean') {
          const view = inputView(shown, modal.positions[index], Math.max(1, innerW - width(prefix)));
          modal.fieldView = view;
          cursor = `\x1b[${bodyY + rowIndex - 1};${bodyX + width(prefix) + view.caret}H\x1b[?25h`;
        }
      }
    } else if (modal.type === 'confirm') {
      putBody([{ text: '', fg: 'fg' }]);
    } else if (modal.type === 'show') {
      const lines = wrap(clean(modal.description || ''), innerW);
      const available = Math.max(1, bodyH);
      modal.scroll = Math.max(0, Math.min(modal.scroll, Math.max(0, lines.length - available)));
      for (let i = modal.scroll; i < Math.min(lines.length, modal.scroll + available); i++) {
        if (!putBody([{ text: lines[i], fg: 'fg' }])) break;
      }
    }

    const hintSpans = [];
    const hintAction = (value, action, fg = 'mute') => hintSpans.push({ text: value, fg, action });
    if (modal.type === 'choose') {
      hintAction('↑↓ 选择  ·  Enter ', 'none');
      hintAction('确认', 'ok', 'sage');
      hintAction('  ·  Esc 关闭', 'cancel');
    } else if (modal.type === 'input') {
      hintAction('Enter ', 'none');
      hintAction('确定', 'ok', 'sage');
      hintAction('  ·  Esc ', 'none');
      hintAction('取消', 'cancel');
    } else if (modal.type === 'form') {
      hintAction('↑↓ 选择 · Enter 下一项 · Space 切换 · Esc ', 'none');
      hintAction('取消', 'cancel');
    } else if (modal.type === 'confirm') {
      hintAction('Enter / y ', 'none');
      hintAction('确认', 'ok', 'sage');
      hintAction('  ·  n / Esc ', 'none');
      hintAction('取消', 'cancel');
    } else {
      hintAction('PgUp/PgDn 滚动 · Esc ', 'none');
      hintAction('关闭', 'cancel');
    }
    rows[dialogHeight - 2] = dialogRow(geometry, dialogHeight - 2, hintSpans, 'raised');
    let hintUsed = 0;
    for (const span of hintSpans) {
      if (span.action && span.action !== 'none') {
        hit.modal.hintButtons.push({ start: left + 1 + hintUsed, end: left + hintUsed + width(span.text), action: span.action });
      }
      hintUsed += width(span.text);
    }
    hit.modal.body = { x: bodyX, y: bodyY, width: innerW, height: bodyH };

    return {
      overlay: rows.map((line, index) => `\x1b[${top + index};${left}H${line}`).join(''),
      cursor,
    };
  }

  function closeModal(value) {
    if (!modal) return;
    const current = modal;
    modal = null;
    current.resolve(value);
    render();
  }

  function dialog(spec) {
    return new Promise(resolve => {
      if (closed) { resolve(null); return; }
      modal = {
        ...spec,
        resolve,
        scroll: 0,
        selected: 0,
        minimized: false,
        fullscreen: false,
        followSelection: spec.type === 'form',
        position: [...String(spec.value || '')].length,
        positions: (spec.values || []).map(value => [...String(value)].length),
      };
      render();
    });
  }
  async function ask(question, { description = '', secret = false, defaultValue = '' } = {}) {
    return dialog({ type: 'input', title: question, description, value: String(defaultValue ?? ''), secret });
  }
  async function form(question, fields, { description = '', submitLabel = '保存' } = {}) {
    const normalizeOption = option => {
      if (typeof option === 'string' || typeof option === 'number' || typeof option === 'boolean') return { value: option, label: String(option) };
      if (Array.isArray(option)) return { value: option[0], label: option[1] == null ? String(option[0]) : String(option[1]) };
      return option;
    };
    const spec = fields.map(field => field && Array.isArray(field.options) ? { ...field, options: field.options.map(normalizeOption) } : field);
    const values = spec.map(field => field.value ?? (field.type === 'boolean' ? false : ''));
    const result = await dialog({ type: 'form', title: question, description, fields: spec, values, submitLabel });
    return result === null ? null : Object.fromEntries(spec.map((field, index) => [field.name, result[index]]));
  }
  async function confirm(question, description) {
    return (await dialog({ type: 'confirm', title: question, description: text(description) })) === true;
  }
  async function show(question, value) {
    const result = await dialog({ type: 'show', title: question, description: text(value) });
    if (result === null) throw Object.assign(new Error('已取消'), { cancelled: true });
  }
  async function choose(question, options, { description = '' } = {}) {
    if (!options || !options.length) { await show(question, '暂无可选项。'); return null; }
    const index = await dialog({ type: 'choose', title: question, description, options });
    return index === null ? null : options[index]?.value;
  }
  function notify(message) { status = clean(message).replace(/\n/g, ' '); schedule(); }
  function resetSession() {
    sequence++;
    if (pageTimer) { (timers.clearInterval || clearInterval)(pageTimer); pageTimer = null; }
    for (const st of pageStates.values()) {
      Object.assign(st, { data: null, loading: false, refreshing: false, lastUpdated: null, error: null, scroll: 0, selected: 0, tabIndex: 0, tabViews: {}, cache: null });
      st.version++;
    }
    onSessionReset();
  }
  async function load(index = active, { automatic = false, preserveView = false } = {}) {
    const page = pages[index];
    const st = pageStates.get(page.id);
    const generation = ++sequence;
    const oldWidth = Math.max(1, hit.innerW || 80);
    const oldSelection = automatic && st.data ? rowsFor(page, st.data, oldWidth, st)[st.selected]?.line : null;
    const oldSelected = st.selected;
    const oldScroll = st.scroll;
    const keepView = (automatic || preserveView) && Boolean(st.data);
    st.generation = generation;
    if (keepView) st.refreshing = true; else { st.loading = true; st.error = null; st.version++; }
    render();
    const mustDefer = () => automatic && (active !== index || focus !== 'menu' || busy || modal);
    try {
      const result = await page.load(api, ctx);
      if (closed || generation !== sequence || mustDefer()) return;
      st.data = result;
      st.lastUpdated = Date.now();
      st.error = null;
      st.version++;
      st.cache = null;
      if (automatic && oldSelection) {
        const newRows = rowsFor(page, result, oldWidth, st);
        const selected = newRows.findIndex(row => row.action && row.line === oldSelection);
        st.selected = selected >= 0 ? selected : 0;
        st.scroll = oldScroll;
      } else if (preserveView) {
        const newRows = rowsFor(page, result, oldWidth, st);
        const maxScroll = Math.max(0, newRows.length - 1);
        st.scroll = Math.max(0, Math.min(oldScroll, maxScroll));
        if (newRows[oldSelected]?.action) {
          st.selected = oldSelected;
        } else {
          const nearest = newRows.findIndex((row, idx) => idx >= oldSelected && row.action);
          const prev = nearest >= 0 ? nearest : newRows.findLastIndex(row => row.action);
          st.selected = prev >= 0 ? prev : 0;
        }
      } else if (!automatic) {
        st.scroll = 0;
        st.selected = 0;
      }
    } catch (error) {
      if (closed || generation !== sequence || mustDefer()) return;
      if (error && error.statusCode === 401 && authenticated) {
        await beginAuthentication('会话已失效，请重新登录。');
        return;
      }
      st.error = error && error.message ? error.message : '请求失败';
      st.version++;
    } finally {
      if (st.generation === generation) {
        st.loading = false;
        st.refreshing = false;
        st.version++;
        if (active === index) render();
      }
    }
  }

  function startPagePolling() {
    if (pageTimer) (timers.clearInterval || clearInterval)(pageTimer);
    if (spinnerTimer) (timers.clearInterval || clearInterval)(spinnerTimer);
    pageTimer = (timers.setInterval || setInterval)(() => {
      if (closed || !authenticated) return;
      const st = state();
      if (!busy && !modal && focus === 'menu' && !st.loading && !st.refreshing) void load(active, { automatic: true });
      else if (!modal) render();
    }, refreshInterval);
    if (pageTimer && typeof pageTimer.unref === 'function') pageTimer.unref();
  }

  async function navigate(id) {
    const next = pages.findIndex(page => page.id === id);
    if (next < 0) { notify('页面不可用'); return; }
    if (!pageAvailable(next)) { notify('此页面功能在当前实例中不可用'); return; }
    const targetArea = areaForPage(next);
    if (targetArea && !areaAllowed(targetArea)) { notify('当前账号无权打开管理后台'); return; }
    rememberTab(state());
    if (targetArea && targetArea.id !== activeArea) { areaLastPage.set(activeArea, active); activeArea = targetArea.id; }
    active = next;
    if (targetArea) areaLastPage.set(targetArea.id, next);
    focus = pages[next].tabs?.length ? 'tabs' : 'content';
    status = '已连接';
    compactMenu = false;
    const st = state();
    restoreTab(st, pages[next]);
    render();
    if (!st.data) await load(next);
  }

  async function beginAuthentication(message) {
    authenticated = false;
    resetSession();
    status = message;
    if (await authenticate(ctx)) {
      authenticated = true;
      status = '已连接';
      startPagePolling();
      await load(active);
    } else closed = true;
  }
  async function relogin(message = '请重新登录。') { await beginAuthentication(message); }
  async function logout() {
    if (onLogout) return onLogout(ctx);
    try { await api('/auth/logout', { method: 'GET', raw: true }); } catch (_) { /* best effort */ }
    await beginAuthentication('已退出当前登录，请重新登录。');
  }
  function resetPages() {
    for (const st of pageStates.values()) {
      Object.assign(st, { data: null, loading: false, refreshing: false, lastUpdated: null, error: null, scroll: 0, selected: 0, subSelected: 0, tabIndex: 0, tabViews: {}, cache: null });
      st.version++;
    }
  }
  const ctx = { api, ask, form, confirm, show, choose, closeModal: () => closeModal(null), notify, navigate, openPage: navigate, relogin, logout, resetPages, refresh: (opts = {}) => load(active, { preserveView: opts?.preserveView !== false }) };

  async function execute(action) {
    if (!action || typeof action.run !== 'function' || busy) return;
    busy = true;
    status = '正在处理…';
    schedule();
    try {
      await action.run(ctx);
    } catch (error) {
      if (error && error.cancelled) status = '已取消';
      else if (error && error.statusCode === 401) {
        await beginAuthentication('会话已失效，请重新登录。');
      } else {
        status = `操作失败：${clean(error && error.message ? error.message : '请求失败')}`;
        try { await show('操作失败', status); } catch (dialogError) { if (!dialogError?.cancelled) throw dialogError; }
      }
    } finally {
      busy = false;
      if (status === '正在处理…') status = '操作完成';
      render();
    }
  }

  function chooseDelta(delta) {
    if (!modal?.options?.length) return;
    modal.selected = Math.max(0, Math.min(modal.options.length - 1, modal.selected + delta));
    modal.followSelection = true;
  }

  function modalResult() {
    if (!modal) return null;
    if (modal.type === 'input') return modal.value;
    if (modal.type === 'choose') return modal.selected;
    if (modal.type === 'form') return modal.values;
    return true;
  }

  function onKey(str, key = {}) {
    if (key.ctrl && key.name === 'c') { if (modal) closeModal(null); else closed = true; return; }
    if (modal) {
      if (key.name === 'escape') { closeModal(null); return; }
      if (modal.minimized) {
        if (key.name === 'return' || str === ' ') { modal.minimized = false; render(); }
        return;
      }
      if (modal.type === 'confirm') {
        if (key.name === 'return' || str === 'y') { closeModal(true); return; }
        if (key.name === 'n') { closeModal(false); return; }
      } else if (modal.type === 'form') {
        if (key.name === 'pageup' || key.name === 'pagedown') { modal.followSelection = false; modal.scroll = Math.max(0, modal.scroll + (key.name === 'pageup' ? -2 : 2)); }
        else if (key.name === 'up' || key.name === 'down' || key.name === 'tab') {
          modal.selected = Math.max(0, Math.min(modal.fields.length - 1, modal.selected + (key.name === 'up' ? -1 : 1)));
          modal.followSelection = true;
        } else if (key.name === 'return') {
          if (modal.selected < modal.fields.length - 1) { modal.selected++; modal.followSelection = true; }
          else { closeModal(modal.values); return; }
        } else {
          const field = modal.fields[modal.selected];
          const current = modal.values[modal.selected];
          if (field?.type === 'boolean' && (str === ' ' || key.name === 'left' || key.name === 'right')) modal.values[modal.selected] = !current;
          else if (field?.options?.length && (str === ' ' || key.name === 'left' || key.name === 'right')) {
            const index = field.options.findIndex(option => option.value === current);
            modal.values[modal.selected] = field.options[(index + 1) % field.options.length].value;
          } else {
            const chars = [...String(current)];
            let pos = modal.positions[modal.selected];
            if (key.name === 'left') pos = Math.max(0, pos - 1);
            else if (key.name === 'right') pos = Math.min(chars.length, pos + 1);
            else if (key.name === 'home' || key.ctrl && key.name === 'a') pos = 0;
            else if (key.name === 'end' || key.ctrl && key.name === 'e') pos = chars.length;
            else if (key.name === 'backspace' && pos > 0) chars.splice(--pos, 1);
            else if (key.name === 'delete' && pos < chars.length) chars.splice(pos, 1);
            else if (key.ctrl && key.name === 'u') { chars.length = 0; pos = 0; }
            else if (str && !key.ctrl && !key.meta && !key.sequence?.startsWith('\x1b')) {
              const added = [...clean(str).replace(/\n/g, '')].slice(0, Math.max(0, 32768 - chars.length));
              chars.splice(pos, 0, ...added);
              pos += added.length;
            }
            modal.values[modal.selected] = chars.join('');
            modal.positions[modal.selected] = pos;
          }
        }
      } else if (modal.type === 'choose') {
        if (key.name === 'up' || key.name === 'down') chooseDelta(key.name === 'up' ? -1 : 1);
        else if (key.name === 'return') closeModal(modal.selected);
        else if (['pageup', 'pagedown'].includes(key.name)) {
          const step = Math.max(1, (hit.modal?.body?.height || 4) - 1);
          modal.scroll = Math.max(0, modal.scroll + (key.name === 'pageup' ? -step : step));
        }
      } else if (modal.type === 'input') {
        if (key.name === 'return') { closeModal(modal.value); return; }
        const chars = [...modal.value];
        let pos = modal.position;
        if (key.name === 'left') pos = Math.max(0, pos - 1);
        else if (key.name === 'right') pos = Math.min(chars.length, pos + 1);
        else if (key.name === 'home' || key.ctrl && key.name === 'a') pos = 0;
        else if (key.name === 'end' || key.ctrl && key.name === 'e') pos = chars.length;
        else if (key.name === 'backspace' && pos > 0) chars.splice(--pos, 1);
        else if (key.name === 'delete' && pos < chars.length) chars.splice(pos, 1);
        else if (key.ctrl && key.name === 'u') { chars.length = 0; pos = 0; }
        else if (str && !key.ctrl && !key.meta && !key.sequence?.startsWith('\x1b')) {
          const added = [...clean(str).replace(/\n/g, '')].slice(0, Math.max(0, 32768 - chars.length));
          chars.splice(pos, 0, ...added);
          pos += added.length;
        }
        modal.value = chars.join('');
        modal.position = pos;
      } else if (modal.type === 'show') {
        if (['pageup', 'pagedown', 'up', 'down'].includes(key.name)) {
          const step = key.name === 'pageup' || key.name === 'pagedown' ? Math.max(1, (hit.modal?.body?.height || 4) - 1) : 1;
          modal.scroll = Math.max(0, modal.scroll + (['up', 'pageup'].includes(key.name) ? -step : step));
        }
      }
      render();
      return;
    }
    const st = state();
    const w = Math.max(1, hit.innerW || 80);
    const rows = rowsFor(pages[active], st.data, w, st);
    const subTargets = row => (Array.isArray(row?.chipHits) ? row.chipHits.filter(chip => !chip.disabled && chip.action) : Array.isArray(row?.cardHits) ? row.cardHits.filter(card => card?.action) : []);
    if (key.name === 'q') { closed = true; return; }
    if (key.name === 'r') { void load(active, { preserveView: Boolean(st.data) }); return; }
    if (key.name === 's') { void navigate('service'); return; }
    if (key.name === 'a' && typeof onAccountClick === 'function') { void execute({ label: '切换账号', run: onAccountClick }); return; }
    if (key.name === 'tab') {
      if (focus === 'menu') { if (!focusTabs()) focusContent(); }
      else if (focus === 'tabs') focusContent();
      else focus = 'menu';
    } else if (key.name === 'left') {
      if (focus === 'tabs') switchTab(st.tabIndex - 1);
      else if (focus === 'menu' && navAreas?.length) switchAreaDelta(-1);
      else if (focus === 'content') {
        const targets = subTargets(rows[st.selected]);
        if (targets.length > 1 && (st.subSelected || 0) > 0) st.subSelected = (st.subSelected || 0) - 1;
        else if (pages[active].tabs?.length) focusTabs();
        else focus = 'menu';
      } else focus = 'menu';
    } else if (key.name === 'right') {
      if (focus === 'tabs') switchTab(st.tabIndex + 1);
      else if (focus === 'menu' && navAreas?.length) switchAreaDelta(1);
      else if (focus === 'content') {
        const targets = subTargets(rows[st.selected]);
        if (targets.length > 1) st.subSelected = ((st.subSelected || 0) + 1) % targets.length;
      } else if (focus === 'menu') { if (!focusTabs()) focusContent(); }
    } else if (key.name === 'up' || key.name === 'down') {
      const delta = key.name === 'up' ? -1 : 1;
      if (focus === 'menu' && compactMenu) {
        const entries = sidebarLines();
        let next = compactMenuIndex;
        do { next += delta; } while (next >= 0 && next < entries.length && !['area', 'page'].includes(entries[next].type));
        if (next >= 0 && next < entries.length) compactMenuIndex = next;
      } else if (focus === 'menu') {
        rememberTab(st);
        const navOrder = navigationPageIndexes();
        const position = navOrder.indexOf(active);
        const nextPosition = Math.max(0, Math.min(navOrder.length - 1, (position < 0 ? 0 : position) + delta));
        active = navOrder[nextPosition] ?? active;
        areaLastPage.set(activeArea, active);
        const next = state();
        restoreTab(next, pages[active]);
        if (!next.data && !next.loading) void load(active);
      } else if (focus === 'content') {
        let index = st.selected + delta;
        while (index >= 0 && index < rows.length && !rows[index].action) index += delta;
        if (index >= 0 && index < rows.length) {
          st.selected = index;
          st.subSelected = 0;
          const bodyH = hit.contentRange?.height || 1;
          if (index < st.scroll) st.scroll = index;
          else if (index >= st.scroll + bodyH) st.scroll = index - bodyH + 1;
        } else st.scroll = Math.max(0, st.scroll + delta);
      }
    } else if (key.name === 'pageup' || key.name === 'pagedown') {
      focus = 'content';
      const bodyH = hit.contentRange?.height || 1;
      st.scroll = Math.max(0, st.scroll + (key.name === 'pageup' ? -1 : 1) * Math.max(1, bodyH - 1));
    } else if (key.name === 'return' && !busy) {
      if (focus === 'menu' && compactMenu) {
        const entry = sidebarLines()[compactMenuIndex];
        if (entry?.type === 'area') switchArea(entry.id);
        else if (entry?.type === 'page') activatePage(entry.index);
      } else if (focus === 'menu') { if (!focusTabs()) focusContent(); }
      else if (focus === 'tabs') focusContent();
      else activateRow(st.selected);
    }
    render();
  }

  function focusTabs() {
    compactMenu = false;
    if (!pages[active].tabs?.length) return false;
    focus = 'tabs';
    render();
    return true;
  }
  function focusContent() {
    compactMenu = false;
    focus = 'content';
    const st = state();
    const w = Math.max(1, hit.innerW || 80);
    const rows = rowsFor(pages[active], st.data, w, st);
    if (!rows[st.selected]?.action) {
      const first = rows.findIndex(row => row.action);
      if (first >= 0) st.selected = first;
    }
    const bodyH = hit.contentRange?.height || 1;
    if (rows[st.selected]?.action) {
      if (st.selected < st.scroll) st.scroll = st.selected;
      else if (st.selected >= st.scroll + bodyH) st.scroll = Math.max(0, st.selected - bodyH + 1);
    }
  }
  function activatePage(index) { if (index < 0 || index >= pages.length) return; void navigate(pages[index].id); }
  function activateRow(index) {
    const st = state();
    const w = Math.max(1, hit.innerW || 80);
    const row = rowsFor(pages[active], st.data, w, st)[index];
    if (!row?.action) return;
    st.selected = index;
    const targets = Array.isArray(row.chipHits)
      ? row.chipHits.filter(chip => !chip.disabled && chip.action)
      : Array.isArray(row.cardHits)
        ? row.cardHits.filter(card => card?.action)
        : [];
    if (targets.length) {
      const target = targets[Math.min(st.subSelected || 0, targets.length - 1)];
      if (target?.action) { void execute(target.action); return; }
    }
    void execute(row.action);
  }

  function closeFromHint(action) {
    if (action === 'ok') { closeModal(modalResult()); return; }
    closeModal(null);
  }

  function onMouse(code, x, y, final) {
    if (final !== 'M' || (code & 60) || x < 1 || y < 1 || x > hit.cols || y > hit.height) return;
    const wheel = code === 64 || code === 65;
    const press = code === 0;
    const direction = code === 64 ? -1 : 1;
    if (!wheel && !press) return;
    if (modal) {
      const box = hit.modal;
      if (!box) return;
      if (press) {
        const dot = box.trafficLights.find(item => y === item.y && x >= item.start && x <= item.end);
        if (dot) {
          if (dot.action === 'close') closeModal(null);
          else if (dot.action === 'minimize') { modal.minimized = !modal.minimized; render(); }
          else if (dot.action === 'fullscreen') { if (modal.minimized) { modal.minimized = false; modal.fullscreen = true; } else modal.fullscreen = !modal.fullscreen; render(); }
          return;
        }
      }
      if (modal.minimized) return;
      if (wheel && x >= box.left && x < box.left + box.width && y >= box.top && y < box.top + box.height) {
        if (modal.type === 'choose') chooseDelta(direction * 3);
        else { modal.scroll = Math.max(0, modal.scroll + direction * 3); }
        render();
        return;
      }
      if (press) {
        const hint = box.hintButtons.find(item => y === box.top + box.height - 2 && x >= item.start && x <= item.end);
        if (hint) { closeFromHint(hint.action); return; }
        const option = box.optionRows.find(item => y === item.y);
        if (option && modal.type === 'choose') { modal.selected = option.index; closeModal(option.index); return; }
        const field = box.fieldRows.find(item => y === item.y);
        if (field && modal.type === 'form') {
          modal.selected = field.index;
          const spec = modal.fields[field.index];
          if (spec.type === 'boolean') modal.values[field.index] = !modal.values[field.index];
          else if (spec.options?.length) {
            const current = spec.options.findIndex(option => option.value === modal.values[field.index]);
            modal.values[field.index] = spec.options[(current + 1) % spec.options.length].value;
          } else if (field.kind === 'value' && modal.fieldView) {
            modal.positions[field.index] = atCell(modal.fieldView, Math.max(0, x - (box.body.x + 4)));
          }
          render();
          return;
        }
        if (modal.type === 'input' && y === box.inputRow && x >= box.inputStart) {
          modal.position = atCell(box.inputView, x - box.inputStart);
          render();
          return;
        }
      }
      return;
    }
    if (busy) return;
    if (press && hit.sidebarFooter && x >= hit.sidebarFooter.start && x <= hit.sidebarFooter.end && y >= hit.sidebarFooter.yMin && y <= hit.sidebarFooter.yMax && typeof onAccountClick === 'function') {
      void execute({ label: '切换账号', run: onAccountClick });
      return;
    }
    if (press && hit.compact && hit.menu && y === 1 && x >= hit.menu.start && x <= hit.menu.end) {
      compactMenu = !compactMenu;
      focus = 'menu';
      if (compactMenu) {
        const entries = navHitEntries;
        const index = entries.findIndex(entry => entry.type === 'page' && entry.index === active);
        compactMenuIndex = index >= 0 ? index : Math.max(0, entries.findIndex(entry => entry.type === 'area' && entry.id === activeArea));
      }
      render();
      return;
    }
    if (press && y === 3 && hit.tabSpans.length) {
      const tab = hit.tabSpans.find(item => x >= item.start && x <= item.end);
      if (tab) { switchTab(tab.index); return; }
    }
    if (press && y === hit.height) {
      if (hit.footer.quit && x >= hit.footer.quit.start && x <= hit.footer.quit.end) { closed = true; return; }
      if (hit.footer.service && x >= hit.footer.service.start && x <= hit.footer.service.end) { void navigate('service'); return; }
      if (hit.footer.refresh && x >= hit.footer.refresh.start && x <= hit.footer.refresh.end) { void load(); return; }
    }
    const row = hit.rows.find(item => item.y === y && (item.type === 'page' || item.type === 'area' ? (hit.compact ? compactMenu : x <= hit.side) : x >= item.start));
    if (wheel) {
      if ((hit.compact && compactMenu) || (!hit.compact && x <= hit.side)) {
        const order = navigationPageIndexes();
        const position = order.indexOf(active);
        const nextPosition = Math.max(0, Math.min(order.length - 1, (position < 0 ? 0 : position) + direction));
        if (order[nextPosition] !== undefined) activatePage(order[nextPosition]);
      } else {
        focus = 'content';
        state().scroll = Math.max(0, state().scroll + direction * 3);
        render();
      }
    } else if (row?.type === 'area') switchArea(row.areaId);
    else if (row?.type === 'page') activatePage(row.index);
    else if (row?.type === 'action') {
      focus = 'content';
      const relX = x - hit.contentStartX - (row.prefixWidth || 0);
      const cardHit = Array.isArray(row.cardHits) ? row.cardHits.find(item => relX >= item.start && relX <= item.end) : null;
      if (cardHit?.action) { state().selected = row.index; void execute(cardHit.action); return; }
      const chipHit = Array.isArray(row.chipHits) ? row.chipHits.find(item => relX >= item.start && relX <= item.end) : null;
      if (chipHit?.action) { state().selected = row.index; void execute(chipHit.action); return; }
      activateRow(row.index);
    }
    else if (press && y >= 3 && y <= hit.height - 2 && (!hit.side || x > hit.side)) { focus = 'content'; render(); }
  }

  const keyboard = new PassThrough();
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let timer = null;
  let afterEscape = false;
  let escapeTail = '';
  let escapeTailTimer = null;
  let discardMouse = false;
  let discardTimer = null;
  function beginMouseDiscard() {
    discardMouse = true;
    clearTimeout(discardTimer);
    discardTimer = setTimeout(() => { discardMouse = false; }, 2000);
  }
  function filter(value) {
    buffer += value;
    clearTimeout(timer);
    while (buffer) {
      const index = buffer.indexOf('\x1b');
      if (index < 0) { keyboard.write(buffer); buffer = ''; break; }
      if (index > 0) { keyboard.write(buffer.slice(0, index)); buffer = buffer.slice(index); }
      if ('\x1b[<'.startsWith(buffer)) break;
      if (buffer.startsWith('\x1b[<')) {
        const match = /^\x1b\[<(\d{1,3});(\d{1,5});(\d{1,5})([Mm])/.exec(buffer);
        if (match) {
          buffer = buffer.slice(match[0].length);
          onMouse(Number(match[1]), Number(match[2]), Number(match[3]), match[4]);
          continue;
        }
        if (/^\x1b\[<[0-9;]{0,16}$/.test(buffer)) break;
        const end = buffer.search(/[Mm]/);
        buffer = end < 0 ? '' : buffer.slice(end + 1);
        if (end < 0) beginMouseDiscard();
        continue;
      }
      keyboard.write(buffer.slice(0, 1));
      buffer = buffer.slice(1);
    }
    if (buffer) {
      timer = setTimeout(() => {
        const rest = buffer;
        buffer = '';
        if (rest === '\x1b') { afterEscape = true; onKey('\x1b', { name: 'escape', sequence: '\x1b' }); }
        else if (rest.startsWith('\x1b[<')) beginMouseDiscard();
        else keyboard.write(rest);
      }, buffer === '\x1b' ? 100 : 150);
    }
  }
  function feed(value) {
    if (discardMouse) {
      const end = value.search(/[^0-9;]/);
      if (end < 0) { beginMouseDiscard(); return; }
      const rest = value.slice(end + (value[end] === 'M' || value[end] === 'm' ? 1 : 0));
      discardMouse = false;
      clearTimeout(discardTimer);
      if (rest) feed(rest);
      return;
    }
    if (!afterEscape) { filter(value); return; }
    escapeTail += value;
    clearTimeout(escapeTailTimer);
    const match = /^\[<(\d{1,3});(\d{1,5});(\d{1,5})[Mm]/.exec(escapeTail);
    if (match) {
      const rest = escapeTail.slice(match[0].length);
      escapeTail = '';
      afterEscape = false;
      if (rest) filter(rest);
      return;
    }
    if (escapeTail === '[' || /^\[<[0-9;]{0,16}$/.test(escapeTail)) {
      escapeTailTimer = setTimeout(() => {
        const rest = escapeTail;
        escapeTail = '';
        afterEscape = false;
        if (rest.startsWith('[<')) beginMouseDiscard();
        else if (rest) filter(rest);
      }, 2000);
      return;
    }
    const rest = escapeTail;
    escapeTail = '';
    afterEscape = false;
    if (rest) filter(rest);
  }
  const onData = chunk => {
    const value = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (value.includes('\x03')) {
      if (modal) closeModal(null);
      else closed = true;
      render();
      return;
    }
    feed(value);
  };
  const onEnd = () => { closed = true; if (modal) closeModal(null); };
  const onResize = () => render();

  try {
    emitKeypressEvents(keyboard);
    keyboard.on('keypress', onKey);
    input.setRawMode(true);
    input.on('data', onData);
    input.on('end', onEnd);
    output.on('resize', onResize);
    input.resume();
    output.write(`\x1b]0;${clean(title)}\x07\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h${theme.osc}`);
    render();
    authenticated = await authenticate(ctx);
    if (authenticated && !closed) {
      status = '已连接';
      startPagePolling();
      await load(active);
    }
    while (!closed && authenticated) await new Promise(resolve => {
      const interval = (timers.setInterval || setInterval)(() => {
        if (closed) { (timers.clearInterval || clearInterval)(interval); resolve(); }
      }, 50);
      if (interval && typeof interval.unref === 'function') interval.ref();
    });
  } finally {
    closed = true;
    sequence++;
    if (modal) closeModal(null);
    if (rerender) clearImmediate(rerender);
    clearTimeout(timer);
    clearTimeout(escapeTailTimer);
    clearTimeout(discardTimer);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGHUP', onSignal);
    if (pageTimer) (timers.clearInterval || clearInterval)(pageTimer);
    if (spinnerTimer) (timers.clearInterval || clearInterval)(spinnerTimer);
    input.off('data', onData);
    input.off('end', onEnd);
    output.off('resize', onResize);
    keyboard.off('keypress', onKey);
    keyboard.destroy();
    try { input.setRawMode(oldRaw); } catch (_) {}
    if (!wasFlowing) input.pause();
    output.write(`${theme.resetOsc}\x1b[?1000l\x1b[?1006l\x1b[0m\x1b[?25h\x1b[?1049l\x1b]0;\x07`);
  }
}

module.exports = { runPagedTui, width, cut, pad, wrap, clean, inputView, atCell };
