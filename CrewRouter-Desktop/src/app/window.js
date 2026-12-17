'use strict';

const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { sameFile } = require('./ipc');

const windowIcon = path.join(__dirname, '..', 'renderer', 'ico.png');

const ABORTED = (error) => error?.code === 'ERR_ABORTED' || error?.errno === -3;

// 导航白名单：启动页只允许自身文件；连接后只允许当前目标 origin。
function allowedNavigation(target, { state, rendererEntry }) {
  try {
    const url = new URL(target);
    if (url.protocol === 'file:') return !state.target && sameFile(fileURLToPath(url), rendererEntry);
    return Boolean(state.target && url.origin === state.target);
  } catch { return false; }
}

function backgroundColorFor(theme, nativeTheme) {
  const dark = theme === 'dark' || (theme !== 'light' && Boolean(nativeTheme?.shouldUseDarkColors));
  // Match the Liquid mineral wallpaper's base tone so the native window frame
  // never flashes an unrelated flat canvas while the renderer paints.
  return dark ? '#21292A' : '#DCE6E7';
}

function createMainWindow({ electron, state, rendererEntry, preloadPath, env = process.env, logger = console, onLoadFailed, openSafeExternal, interceptNavigation }) {
  const width = Number(env.CREWROUTER_WINDOW_WIDTH) || 1024;
  const height = Number(env.CREWROUTER_WINDOW_HEIGHT) || 720;
  const win = new electron.BrowserWindow({
    width,
    height,
    minWidth: 720,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,
    icon: windowIcon,
    backgroundColor: backgroundColorFor(state.theme, electron.nativeTheme),
    title: 'CrewRouter Desktop',
    webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const contents = win.webContents;
  const syncBackground = () => {
    if (win.isDestroyed()) return;
    win.setBackgroundColor(backgroundColorFor(state.theme, electron.nativeTheme));
  };
  state.on('change', syncBackground);
  electron.nativeTheme?.on?.('updated', syncBackground);
  win.on('closed', () => {
    state.off('change', syncBackground);
    electron.nativeTheme?.removeListener?.('updated', syncBackground);
  });
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    logger.error(`[renderer] load failed (${errorCode}) ${errorDescription} ${validatedURL}`);
    onLoadFailed?.({ errorCode, errorDescription, url: validatedURL });
  });
  contents.on('render-process-gone', (_event, details) => { logger.error(`[renderer] render process gone: ${details.reason}`); });
  contents.on('console-message', (_event, level, message, line, sourceId) => { if (level >= 2) logger.error(`[renderer:${level}] ${message} (${sourceId}:${line})`); });
  contents.setWindowOpenHandler(({ url }) => { if (interceptNavigation?.(url)) return { action: 'deny' }; openSafeExternal(url).catch((error) => logger.warn(`[window-open] ${error.message}`)); return { action: 'deny' }; });
  contents.on('will-navigate', (event, url) => {
    if (interceptNavigation?.(url)) { event.preventDefault(); return; }
    if (allowedNavigation(url, { state, rendererEntry })) return;
    event.preventDefault();
    openSafeExternal(url).catch((error) => logger.warn(`[navigate] ${error.message}`));
  });
  let navigationSource = '';
  contents.on('did-start-navigation', (_event, url, _inPlace, isMainFrame) => { if (isMainFrame !== false) navigationSource = url; });
  contents.on('will-redirect', (event, url, _inPlace, isMainFrame) => {
    if (isMainFrame !== false && interceptNavigation?.(url, { redirect: true, source: navigationSource })) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());

  async function loadLauncher() {
    if (win.isDestroyed()) return;
    try { await win.loadFile(rendererEntry); } catch (error) { if (!ABORTED(error)) throw error; }
  }
  async function loadTarget(url) {
    if (win.isDestroyed()) throw new Error('主窗口已关闭');
    try { await win.loadURL(url); } catch (error) { if (!ABORTED(error)) throw error; }
  }
  function currentUrl() { try { return win.isDestroyed() ? '' : contents.getURL(); } catch { return ''; } }
  function send(channel, payload) { if (!win.isDestroyed()) contents.send(channel, payload); }
  function focus() { if (win.isDestroyed()) return; if (win.isMinimized()) win.restore(); win.focus(); }

  return { win, loadLauncher, loadTarget, currentUrl, send, focus };
}

module.exports = { createMainWindow, allowedNavigation, backgroundColorFor };
