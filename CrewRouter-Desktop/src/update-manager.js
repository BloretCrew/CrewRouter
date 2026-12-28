'use strict';

const fs = require('node:fs');

const RELEASES_URL = 'https://api.github.com/repos/BloretCrew/CrewRouter/releases?per_page=50';
const REPO_URL = 'https://github.com/BloretCrew/CrewRouter';
const DEFAULT_CONFIG = Object.freeze({ autoCheck: true, autoInstall: false, channel: 'beta' });
const CHANNELS = new Set(['stable', 'beta']);
const FIRST_CHECK_DELAY_MS = 60 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10 * 1000;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const wrappedCheckUpdaters = new WeakSet();

function hasPrototypeChannelAccessor(updater) {
  let proto = Object.getPrototypeOf(updater);
  while (proto && proto !== Object.prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'channel');
    if (descriptor) return Boolean(descriptor.get && descriptor.set);
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

// electron-updater GitHubProvider 把非空 updater.channel 当 tag 预发布后缀过滤，显式 'latest' 会漏掉 beta/stable tag。
// 仅在 checkForUpdates 元数据读取期间清空私有 _channel，结束后恢复为 'latest'，并避开 setter 改写 allowDowngrade。
function wrapChannelLookup(updater) {
  if (!hasPrototypeChannelAccessor(updater) || wrappedCheckUpdaters.has(updater) || typeof updater.checkForUpdates !== 'function') return;
  const originalCheck = updater.checkForUpdates.bind(updater);
  wrappedCheckUpdaters.add(updater);
  updater.checkForUpdates = (...args) => {
    if (updater.channel !== 'latest') return originalCheck(...args);
    updater._channel = null;
    const restore = () => { updater._channel = 'latest'; };
    try {
      const result = originalCheck(...args);
      if (result && typeof result.finally === 'function') return result.finally(restore);
      restore();
      return result;
    } catch (error) { restore(); throw error; }
  };
}

function parseSemver(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim().replace(/^v/i, '');
  const match = SEMVER_RE.exec(value);
  if (!match) return null;
  const numbers = match.slice(1, 4).map(Number);
  if (numbers.some((num) => !Number.isSafeInteger(num))) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some((part) => !part || (/^\d+$/.test(part) && part.length > 1 && part.startsWith('0')))) return null;
  return { major: numbers[0], minor: numbers[1], patch: numbers[2], prerelease, build: match[5] || '' };
}

function comparePrerelease(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (index >= a.length) return -1;
    if (index >= b.length) return 1;
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return Number(left) < Number(right) ? -1 : 1;
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

function compareSemver(left, right) {
  const a = typeof left === 'string' ? parseSemver(left) : left;
  const b = typeof right === 'string' ? parseSemver(right) : right;
  if (!a || !b || !Number.isInteger(a.major) || !Number.isInteger(b.major)) throw new Error(`无效的 semver: ${left} / ${right}`);
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease || [], b.prerelease || []);
}

function releaseVersionOf(item) {
  if (!item || typeof item !== 'object') return null;
  const raw = item.version || item.tag_name;
  if (typeof raw !== 'string') return null;
  const parsed = parseSemver(raw);
  if (!parsed) return null;
  return `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease.length ? `-${parsed.prerelease.join('.')}` : ''}`;
}

function selectLatestRelease(releases, channel = 'beta') {
  if (!CHANNELS.has(channel)) throw new Error(`无效的更新渠道: ${channel}`);
  if (!Array.isArray(releases)) return null;
  const candidates = [];
  for (const item of releases) {
    if (!item || item.draft === true) continue;
    const version = releaseVersionOf(item);
    if (!version) continue;
    const hasPrerelease = Boolean(item.prerelease) || parseSemver(version).prerelease.length > 0;
    if (channel === 'stable' && hasPrerelease) continue;
    candidates.push({ ...item, version });
  }
  candidates.sort((a, b) => compareSemver(b.version, a.version) || String(a.tag_name || '').localeCompare(String(b.tag_name || '')));
  return candidates[0] || null;
}

function formatReleaseNotes(notes) {
  if (typeof notes === 'string') return notes;
  if (Array.isArray(notes)) return notes.map((entry) => entry?.note || '').filter(Boolean).join('\n\n') || null;
  return null;
}

function findMacDmgAsset(release, arch) {
  const assets = Array.isArray(release?.assets) ? release.assets.filter((asset) => asset && typeof asset.name === 'string' && asset.name.toLowerCase().endsWith('.dmg')) : [];
  const named = (predicate) => assets.filter((asset) => predicate(asset.name.toLowerCase())).sort((a, b) => a.name.localeCompare(b.name))[0] || null;
  if (arch === 'arm64') return named((name) => name.includes('arm64')) || null;
  if (arch === 'x64') return named((name) => !name.includes('arm64'));
  return null;
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return { signal: AbortSignal.timeout(ms), clear() {} };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function readStoredAutoUpdate(store) {
  if (!store) return {};
  if (typeof store.getSettings === 'function') return store.getSettings()?.autoUpdate || {};
  if (typeof store.get === 'function') return store.get('autoUpdate') || {};
  if (typeof store.load === 'function') {
    const data = store.load();
    return data?.autoUpdate || (data && (data.autoInstall !== undefined || data.channel !== undefined) ? data : {});
  }
  return store.autoUpdate || {};
}

function writeStoredAutoUpdate(store, config) {
  if (!store) return;
  if (typeof store.getSettings === 'function' && typeof store.saveSettings === 'function') {
    store.saveSettings({ ...store.getSettings(), autoUpdate: { ...config } });
    return;
  }
  if (typeof store.set === 'function') { store.set('autoUpdate', { ...config }); return; }
  if (typeof store.save === 'function' && typeof store.load === 'function') {
    store.save({ ...store.load(), autoUpdate: { ...config } });
    return;
  }
  store.autoUpdate = { ...config };
}

function createUpdateManager(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const env = options.env || process.env;
  const fsImpl = options.fsImpl || fs;
  const logger = options.logger || { warn() {}, error() {} };
  const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
  let electron = options.electron || null;
  let autoUpdater = options.autoUpdater || null;
  let autoUpdaterAttached = false;
  const listeners = [];
  const isPackaged = options.isPackaged !== undefined ? Boolean(options.isPackaged) : Boolean(electron?.app?.isPackaged);
  const currentVersion = String(options.appVersion || electron?.app?.getVersion?.() || require('../package.json').version || '0.0.0').replace(/^v/i, '');
  const store = options.store || options.persistence || null;
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};

  const platformSupported = ['win32', 'linux', 'darwin'].includes(platform);
  const stored = readStoredAutoUpdate(store);
  const initial = { ...DEFAULT_CONFIG };
  if (typeof stored.autoCheck === 'boolean') initial.autoCheck = stored.autoCheck;
  if (typeof stored.autoInstall === 'boolean') initial.autoInstall = stored.autoInstall;
  if (CHANNELS.has(stored.channel)) initial.channel = stored.channel;
  if (options.config && typeof options.config === 'object') {
    if (typeof options.config.autoCheck === 'boolean') initial.autoCheck = options.config.autoCheck;
    if (typeof options.config.autoInstall === 'boolean') initial.autoInstall = options.config.autoInstall;
    if (CHANNELS.has(options.config.channel)) initial.channel = options.config.channel;
  }

  const config = initial;
  const appImagePath = () => (env.APPIMAGE && typeof env.APPIMAGE === 'string' ? env.APPIMAGE : null);
  function appImageWritable() {
    if (platform !== 'linux') return true;
    const target = appImagePath();
    if (!target) return false;
    try {
      fsImpl.accessSync(target, (fsImpl.constants || fs.constants).W_OK);
      return true;
    } catch { return false; }
  }
  function canAutoInstall() {
    if (!isPackaged) return false;
    if (platform === 'win32') return true;
    if (platform === 'linux') return appImageWritable();
    return false;
  }
  function defaultReason() {
    if (!isPackaged) return '开发模式不执行自动更新';
    if (!platformSupported) return '当前平台不支持自动更新';
    if (platform === 'linux' && !appImageWritable()) return '未通过可写 AppImage 运行（AppImage 缺失或文件不可写），仅检查并提示手动下载替换';
    return null;
  }

  const state = {
    supported: isPackaged && platformSupported,
    reason: defaultReason(),
    platform,
    arch,
    currentVersion,
    latestVersion: null,
    channel: config.channel,
    autoInstall: config.autoInstall,
    autoCheck: config.autoCheck,
    phase: 'idle',
    progress: null,
    htmlUrl: null,
    downloadUrl: null,
    releaseNotes: null,
    macManualUpdate: platform === 'darwin',
    canRestart: false,
    canAutoInstall: canAutoInstall(),
    hasUpdate: false,
    error: null,
  };

  function getState() {
    state.channel = config.channel;
    state.autoInstall = config.autoInstall;
    state.autoCheck = config.autoCheck;
    state.canAutoInstall = canAutoInstall();
    state.reason = state.supported ? defaultReason() : state.reason;
    if (platform === 'darwin') state.macManualUpdate = true;
    return { ...state };
  }

  function emitChange() {
    const snapshot = getState();
    try { onChange(snapshot); } catch (error) { logger.warn?.(`[update] onChange failed: ${error.message}`); }
  }

  function patchState(patch) {
    Object.assign(state, patch);
    emitChange();
  }

  function applyAutoUpdaterConfig(updater) {
    updater.channel = 'latest';
    updater.allowPrerelease = config.channel === 'beta';
    updater.allowDowngrade = false;
    updater.autoDownload = config.autoInstall && canAutoInstall();
    updater.autoInstallOnAppQuit = true;
  }

  function releaseHtmlUrl(version) {
    return version ? `${REPO_URL}/releases/tag/v${String(version).replace(/^v/i, '')}` : null;
  }

  function detachAutoUpdater() {
    if (!autoUpdater || !autoUpdaterAttached) return;
    for (const [event, handler] of listeners) {
      if (typeof autoUpdater.removeListener === 'function') autoUpdater.removeListener(event, handler);
      else if (typeof autoUpdater.off === 'function') autoUpdater.off(event, handler);
    }
    listeners.length = 0;
    autoUpdaterAttached = false;
  }

  function attachAutoUpdater(updater) {
    if (autoUpdaterAttached || !updater?.on) return;
    wrapChannelLookup(updater);
    const on = (event, handler) => { updater.on(event, handler); listeners.push([event, handler]); };
    on('checking-for-update', () => {
      patchState({ phase: 'checking', progress: null, error: null });
    });
    on('update-available', (info = {}) => {
      const latestVersion = info.version || state.latestVersion;
      const htmlUrl = releaseHtmlUrl(latestVersion);
      patchState({
        phase: 'available',
        latestVersion,
        hasUpdate: latestVersion ? compareSemverSafe(currentVersion, latestVersion) < 0 : false,
        progress: null,
        htmlUrl: htmlUrl || state.htmlUrl,
        downloadUrl: canAutoInstall() ? state.downloadUrl : (htmlUrl || state.downloadUrl),
        releaseNotes: formatReleaseNotes(info.releaseNotes) || state.releaseNotes,
        canRestart: false,
        error: null,
      });
    });
    on('update-not-available', (info = {}) => {
      patchState({
        phase: 'up_to_date',
        latestVersion: info.version || state.latestVersion || currentVersion,
        hasUpdate: false,
        progress: null,
        canRestart: false,
        error: null,
      });
    });
    on('download-progress', (info = {}) => {
      const percent = Number.isFinite(info.percent) ? Math.round(info.percent * 10) / 10 : state.progress;
      patchState({ phase: 'downloading', progress: percent, error: null });
    });
    on('update-downloaded', (info = {}) => {
      const latestVersion = info.version || state.latestVersion;
      patchState({
        phase: 'downloaded',
        latestVersion,
        hasUpdate: true,
        progress: 100,
        htmlUrl: releaseHtmlUrl(latestVersion) || state.htmlUrl,
        canRestart: true,
        error: null,
      });
      if (config.autoInstall && canAutoInstall()) {
        try { updater.quitAndInstall(false, true); } catch (error) { patchState({ error: error.message || String(error) }); }
      }
    });
    on('error', (error) => {
      patchState({ phase: 'error', progress: null, error: error?.message || String(error || '更新检查失败') });
    });
    autoUpdaterAttached = true;
    applyAutoUpdaterConfig(updater);
  }

  function getAutoUpdater() {
    if (platform === 'darwin') return null;
    if (!autoUpdater) {
      try { autoUpdater = require('electron-updater').autoUpdater; }
      catch (error) { throw new Error(`electron-updater 不可用: ${error.message}`); }
    }
    attachAutoUpdater(autoUpdater);
    applyAutoUpdaterConfig(autoUpdater);
    return autoUpdater;
  }

  function compareSemverSafe(a, b) {
    try { return compareSemver(a, b); } catch { return 0; }
  }

  async function fetchMacRelease() {
    const timeout = timeoutSignal(REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(RELEASES_URL, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `CrewRouter-Desktop-Updater/${currentVersion}`,
        },
        signal: timeout.signal,
      });
      if (!response || response.ok === false || (Number.isFinite(response.status) && response.status >= 400)) {
        throw new Error(`GitHub Releases 请求失败 (HTTP ${response?.status || 'unknown'})`);
      }
      const releases = await response.json();
      if (!Array.isArray(releases)) throw new Error('GitHub Releases 返回格式无效');
      return selectLatestRelease(releases, config.channel);
    } finally { timeout.clear(); }
  }

  let checkingPromise = null;
  async function performCheck() {
    if (platform === 'darwin') {
      patchState({ phase: 'checking', progress: null, error: null });
      try {
        const latest = await fetchMacRelease();
        if (!latest) {
          patchState({ phase: 'up_to_date', latestVersion: null, hasUpdate: false, downloadUrl: null, canRestart: false, reason: null });
          return getState();
        }
        const hasUpdate = compareSemver(currentVersion, latest.version) < 0;
        const asset = findMacDmgAsset(latest, arch);
        patchState({
          phase: hasUpdate ? 'available' : 'up_to_date',
          latestVersion: latest.version,
          hasUpdate,
          htmlUrl: latest.html_url || releaseHtmlUrl(latest.version),
          downloadUrl: asset?.browser_download_url || null,
          releaseNotes: latest.body || null,
          macManualUpdate: true,
          canRestart: false,
          progress: null,
          reason: null,
          error: null,
        });
      } catch (error) {
        patchState({ phase: 'error', error: error?.message || String(error), progress: null, canRestart: false });
      }
      return getState();
    }

    let updater;
    try { updater = getAutoUpdater(); }
    catch (error) {
      patchState({ phase: 'error', error: error.message, canRestart: false });
      return getState();
    }
    patchState({ phase: 'checking', progress: null, error: null, reason: defaultReason() });
    try {
      await updater.checkForUpdates();
    } catch (error) {
      if (state.phase !== 'error') patchState({ phase: 'error', error: error?.message || String(error), progress: null });
    }
    return getState();
  }

  function checkForUpdates() {
    if (!state.supported || !isPackaged) return Promise.resolve(getState());
    if (checkingPromise) return checkingPromise;
    checkingPromise = performCheck().finally(() => { checkingPromise = null; });
    return checkingPromise;
  }

  function setConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('更新配置必须是对象');
    if (patch.autoInstall !== undefined && typeof patch.autoInstall !== 'boolean') throw new Error('autoInstall 必须是布尔值');
    if (patch.autoCheck !== undefined && typeof patch.autoCheck !== 'boolean') throw new Error('autoCheck 必须是布尔值');
    if (patch.channel !== undefined && !CHANNELS.has(patch.channel)) throw new Error('channel 必须是 stable 或 beta');
    const next = {
      autoCheck: patch.autoCheck === undefined ? config.autoCheck : patch.autoCheck,
      autoInstall: patch.autoInstall === undefined ? config.autoInstall : patch.autoInstall,
      channel: patch.channel === undefined ? config.channel : patch.channel,
    };
    writeStoredAutoUpdate(store, next);
    const channelChanged = next.channel !== config.channel;
    Object.assign(config, next);
    if (channelChanged) {
      Object.assign(state, { latestVersion: null, hasUpdate: false, phase: 'idle', progress: null, htmlUrl: null, downloadUrl: null, releaseNotes: null, canRestart: false, error: null });
    }
    if (isPackaged && platform !== 'darwin' && (autoUpdater || patch.autoInstall !== undefined || channelChanged)) {
      try { getAutoUpdater(); } catch (error) { logger.warn?.(`[update] ${error.message}`); }
    }
    emitChange();
    return getState();
  }

  function quitAndInstall() {
    if (!isPackaged || platform === 'darwin' || !canAutoInstall()) throw new Error('当前环境不支持自动重启安装');
    if (state.phase !== 'downloaded' && !state.canRestart) throw new Error('更新尚未下载完成，无法重启安装');
    const updater = getAutoUpdater();
    return updater.quitAndInstall(false, true);
  }

  function openExternalUrl(url) {
    if (typeof url !== 'string' || !url) throw new Error('更新链接无效');
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('更新链接无效'); }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') throw new Error('仅允许打开 github.com 的 HTTPS 链接');
    let shell = electron?.shell;
    if (!shell?.openExternal) {
      try { electron = electron || require('electron'); shell = electron?.shell; } catch {}
    }
    if (typeof shell?.openExternal !== 'function') throw new Error('当前环境不支持打开外部链接');
    return shell.openExternal(url);
  }

  let initialTimer = null;
  let intervalTimer = null;
  let started = false;
  function start() {
    if (started || !isPackaged || !state.supported) return;
    started = true;
    if (platform !== 'darwin') { try { getAutoUpdater(); } catch (error) { logger.warn?.(`[update] ${error.message}`); } }
    initialTimer = setTimeout(() => {
      if (config.autoCheck !== false) void checkForUpdates();
    }, FIRST_CHECK_DELAY_MS);
    intervalTimer = setInterval(() => {
      if (config.autoCheck !== false) void checkForUpdates();
    }, CHECK_INTERVAL_MS);
    initialTimer.unref?.();
    intervalTimer.unref?.();
  }

  function stop() {
    if (initialTimer) clearTimeout(initialTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    initialTimer = null;
    intervalTimer = null;
    started = false;
    detachAutoUpdater();
  }

  if (autoUpdater && platform !== 'darwin') attachAutoUpdater(autoUpdater);

  return {
    getState,
    setConfig,
    checkForUpdates,
    checkNow: checkForUpdates,
    quitAndInstall,
    openExternalUrl,
    start,
    stop,
  };
}

module.exports = {
  createUpdateManager,
  parseSemver,
  compareSemver,
  selectLatestRelease,
  DEFAULT_UPDATE_CONFIG: DEFAULT_CONFIG,
};
