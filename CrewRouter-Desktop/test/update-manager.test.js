'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createUpdateManager, parseSemver, compareSemver, selectLatestRelease } = require('../src/update-manager');

class FakeAutoUpdater extends EventEmitter {
  constructor(onCheck) {
    super();
    this.onCheck = onCheck;
    this.checkCalls = 0;
    this.quitCalls = [];
    this.autoDownloadAtCheck = [];
  }
  async checkForUpdates() {
    this.checkCalls += 1;
    this.autoDownloadAtCheck.push(this.autoDownload);
    if (this.onCheck) return this.onCheck(this);
    return null;
  }
  quitAndInstall(...args) { this.quitCalls.push(args); }
}

function memorySettingsStore(initial = {}) {
  let settings = { autoUpdate: { autoCheck: true, autoInstall: false, channel: 'beta' }, ...initial };
  const writes = [];
  return {
    writes,
    getSettings: () => settings,
    saveSettings(next) { settings = { ...settings, ...next }; writes.push(settings); return settings; },
    current: () => settings,
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-update-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('parseSemver and compareSemver implement full semver prerelease precedence', () => {
  assert.deepEqual(parseSemver('v27.0.0-beta.5'), { major: 27, minor: 0, patch: 0, prerelease: ['beta', '5'], build: '' });
  assert.equal(parseSemver('not-a-version'), null);
  assert.equal(parseSemver('1.0.0-01'), null);
  assert.ok(compareSemver('27.0.0-beta.5', '27.0.0-beta.6') < 0);
  assert.ok(compareSemver('27.0.0-beta.6', '27.0.0') < 0);
  assert.equal(compareSemver('v1.2.3', '1.2.3+build.9'), 0);
  assert.ok(compareSemver('1.0.0-alpha', '1.0.0-alpha.1') < 0);
  assert.ok(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10') < 0);
  assert.ok(compareSemver('1.0.0-alpha.beta', '1.0.0-beta') < 0);
  assert.ok(compareSemver('2.0.0', '1.9.9') > 0);
  assert.throws(() => compareSemver('broken', '1.0.0'), /semver/);
});

test('selectLatestRelease ignores drafts and non-semver tags and filters channels by semver', () => {
  const releases = [
    { tag_name: 'v27.0.0-beta.5', prerelease: true, draft: false },
    { tag_name: 'v99.0.0', prerelease: false, draft: true },
    { tag_name: 'v1.0.0', prerelease: false, draft: false },
    { tag_name: 'v27.0.0-beta.6', prerelease: true, draft: false },
    { tag_name: 'v1.0.0-rc.1', prerelease: false, draft: false },
    { tag_name: 'nightly', prerelease: true, draft: false },
  ];
  const beta = selectLatestRelease(releases, 'beta');
  assert.equal(beta.version, '27.0.0-beta.6');
  assert.equal(beta.tag_name, 'v27.0.0-beta.6');
  assert.equal(selectLatestRelease(releases, 'stable').version, '1.0.0');
  assert.equal(selectLatestRelease([...releases, { tag_name: '30.0.0', prerelease: false }], 'beta').version, '30.0.0');
  assert.equal(selectLatestRelease([{ tag_name: 'v2.0.0', prerelease: false }], 'stable').version, '2.0.0');
  assert.equal(selectLatestRelease([], 'beta'), null);
  assert.throws(() => selectLatestRelease(releases, 'nightly'), /渠道/);
});

test('Windows NSIS uses electron-updater channels, autoInstall policy, events and persistence', async (t) => {
  const store = memorySettingsStore();
  const changes = [];
  let checkNumber = 0;
  const updater = new FakeAutoUpdater((self) => {
    checkNumber += 1;
    if (checkNumber === 1) {
      self.emit('checking-for-update');
      self.emit('update-available', { version: '27.0.0-beta.6', releaseNotes: 'Beta notes' });
    } else {
      self.emit('update-not-available', { version: '27.0.0-beta.6' });
    }
  });
  const manager = createUpdateManager({
    platform: 'win32', arch: 'x64', isPackaged: true, appVersion: '27.0.0-beta.5',
    autoUpdater: updater, store, onChange: (state) => changes.push(state),
  });
  t.after(() => manager.stop());

  const initial = manager.getState();
  for (const key of ['supported', 'reason', 'platform', 'arch', 'currentVersion', 'latestVersion', 'channel', 'autoInstall', 'autoCheck', 'phase', 'progress', 'htmlUrl', 'downloadUrl', 'releaseNotes', 'macManualUpdate', 'canRestart', 'error']) assert.ok(key in initial, `missing ${key}`);
  assert.equal(initial.supported, true);
  assert.equal(initial.channel, 'beta');
  assert.equal(initial.autoInstall, false);
  assert.equal(updater.channel, 'latest');
  assert.equal(updater.allowPrerelease, true);
  assert.equal(updater.allowDowngrade, false);
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, true);

  assert.throws(() => manager.quitAndInstall(), /尚未下载完成/);
  await manager.checkForUpdates();
  assert.equal(updater.checkCalls, 1);
  assert.equal(updater.autoDownloadAtCheck[0], false);
  let current = manager.getState();
  assert.equal(current.phase, 'available');
  assert.equal(current.latestVersion, '27.0.0-beta.6');
  assert.equal(current.releaseNotes, 'Beta notes');
  assert.match(current.htmlUrl, /v27\.0\.0-beta\.6$/);
  assert.equal(current.canRestart, false);

  updater.emit('download-progress', { percent: 42.34 });
  current = manager.getState();
  assert.equal(current.phase, 'downloading');
  assert.equal(current.progress, 42.3);

  manager.setConfig({ autoInstall: true });
  assert.equal(updater.autoDownload, true);
  assert.deepEqual(store.current().autoUpdate, { autoCheck: true, autoInstall: true, channel: 'beta' });
  updater.emit('update-downloaded', { version: '27.0.0-beta.6' });
  current = manager.getState();
  assert.equal(current.phase, 'downloaded');
  assert.equal(current.canRestart, true);
  assert.equal(current.progress, 100);
  assert.deepEqual(updater.quitCalls, [[false, true]], 'autoInstall=true automatically installs once downloaded');

  manager.setConfig({ channel: 'stable' });
  assert.equal(updater.allowPrerelease, false);
  current = manager.getState();
  assert.equal(current.latestVersion, null, 'channel switch resets latestVersion');
  assert.equal(current.phase, 'idle');
  assert.equal(current.canRestart, false);
  manager.setConfig({ channel: 'beta', autoInstall: false });
  assert.equal(updater.allowPrerelease, true);
  assert.equal(updater.autoDownload, false);

  await manager.checkForUpdates();
  assert.equal(manager.getState().phase, 'up_to_date');
  assert.throws(() => manager.quitAndInstall(), /尚未下载完成/);
});

test('quitAndInstall manual entry requires downloaded phase when autoInstall stays off', () => {
  const updater = new FakeAutoUpdater();
  const manager = createUpdateManager({ platform: 'win32', arch: 'x64', isPackaged: true, appVersion: '1.0.0', autoUpdater: updater });
  assert.throws(() => manager.quitAndInstall(), /尚未下载完成/);
  updater.emit('update-available', { version: '1.1.0' });
  updater.emit('update-downloaded', { version: '1.1.0' });
  assert.equal(updater.quitCalls.length, 0, 'autoInstall=false does not auto quitAndInstall');
  manager.quitAndInstall();
  assert.deepEqual(updater.quitCalls, [[false, true]]);
  manager.stop();
});

test('Linux AppImage autoDownload and auto install require a writable APPIMAGE file', async (t) => {
  const dir = tempDir(t);
  const imagePath = path.join(dir, 'CrewRouter.AppImage');
  await fsp.writeFile(imagePath, 'fake appimage');

  const writableUpdater = new FakeAutoUpdater();
  const writable = createUpdateManager({
    platform: 'linux', arch: 'x64', isPackaged: true, appVersion: '27.0.0-beta.5',
    env: { APPIMAGE: imagePath }, autoUpdater: writableUpdater,
  });
  writable.setConfig({ autoInstall: true });
  assert.equal(writable.getState().canAutoInstall, true);
  assert.equal(writable.getState().reason, null);
  assert.equal(writableUpdater.autoDownload, true);
  writableUpdater.emit('update-available', { version: '27.0.0-beta.6' });
  writableUpdater.emit('update-downloaded', { version: '27.0.0-beta.6' });
  assert.equal(writableUpdater.quitCalls.length, 1);
  writable.stop();

  for (const badEnv of [{ APPIMAGE: path.join(dir, 'does-not-exist.AppImage') }, {}]) {
    const updater = new FakeAutoUpdater((self) => self.emit('update-available', { version: '27.0.0-beta.6' }));
    const manager = createUpdateManager({
      platform: 'linux', arch: 'x64', isPackaged: true, appVersion: '27.0.0-beta.5',
      env: badEnv, autoUpdater: updater,
    });
    manager.setConfig({ autoInstall: true });
    const before = manager.getState();
    assert.equal(before.supported, true, 'checks remain supported');
    assert.equal(before.canAutoInstall, false);
    assert.equal(updater.autoDownload, false, 'non-writable AppImage must not auto download');
    assert.match(before.reason, /AppImage/);
    await manager.checkNow();
    const after = manager.getState();
    assert.equal(after.phase, 'available');
    assert.ok(after.downloadUrl || after.htmlUrl, 'manual fallback link provided');
    updater.emit('update-downloaded', { version: '27.0.0-beta.6' });
    assert.equal(updater.quitCalls.length, 0, 'degraded Linux AppImage never auto installs');
    manager.stop();
  }
});

const MAC_RELEASES = [
  { tag_name: 'v99.0.0', draft: true, prerelease: false, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v99.0.0', assets: [{ name: 'draft.dmg', browser_download_url: 'https://github.com/draft.dmg' }] },
  { tag_name: 'v1.0.0', draft: false, prerelease: false, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v1.0.0', body: 'stable 1', assets: [{ name: 'CrewRouter-1.0.0.dmg', browser_download_url: 'https://github.com/stable-x64.dmg' }] },
  { tag_name: 'v27.0.0-beta.5', draft: false, prerelease: true, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.5', assets: [{ name: 'CrewRouter-27.0.0-beta.5-arm64.dmg', browser_download_url: 'https://github.com/beta5-arm64.dmg' }] },
  {
    tag_name: 'v27.0.0-beta.6', draft: false, prerelease: true, body: 'Beta 6 body', html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.6',
    assets: [
      { name: 'CrewRouter.Desktop-27.0.0-beta.6.dmg', browser_download_url: 'https://github.com/beta6-x64.dmg' },
      { name: 'CrewRouter.Desktop-27.0.0-beta.6-arm64.dmg', browser_download_url: 'https://github.com/beta6-arm64.dmg' },
      { name: 'CrewRouter.Desktop-27.0.0-beta.6-arm64.dmg.blockmap', browser_download_url: 'https://github.com/beta6-arm64.blockmap' },
    ],
  },
];
const MAC_STABLE_RELEASES = [...MAC_RELEASES, {
  tag_name: 'v28.0.0', draft: false, prerelease: false, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v28.0.0',
  assets: [
    { name: 'CrewRouter-28.0.0.dmg', browser_download_url: 'https://github.com/28-x64.dmg' },
    { name: 'CrewRouter-28.0.0-arm64.dmg', browser_download_url: 'https://github.com/28-arm64.dmg' },
  ],
}];

test('macOS checks GitHub Releases by channel, matches dmg by arch and never downloads via electron-updater', async (t) => {
  const calls = [];
  let feed = MAC_RELEASES;
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => feed };
  };
  const updater = new FakeAutoUpdater();
  const electron = { shell: { opened: [], async openExternal(url) { this.opened.push(url); } } };
  const arm64 = createUpdateManager({ platform: 'darwin', arch: 'arm64', isPackaged: true, appVersion: '27.0.0-beta.4', fetchImpl, autoUpdater: updater, electron });
  t.after(() => arm64.stop());
  assert.equal(arm64.getState().macManualUpdate, true);
  const armState = await arm64.checkForUpdates();
  assert.equal(armState.latestVersion, '27.0.0-beta.6', 'beta channel picks highest beta above lower stable 1.0.0');
  assert.equal(armState.phase, 'available');
  assert.equal(armState.hasUpdate, true);
  assert.equal(armState.macManualUpdate, true);
  assert.equal(armState.canRestart, false);
  assert.equal(armState.downloadUrl, 'https://github.com/beta6-arm64.dmg');
  assert.equal(armState.htmlUrl, MAC_RELEASES.find((item) => item.tag_name === 'v27.0.0-beta.6').html_url);
  assert.equal(armState.releaseNotes, 'Beta 6 body');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /releases\?per_page=50$/);
  assert.equal(calls[0].options.headers.Accept, 'application/vnd.github+json');
  assert.equal(calls[0].options.headers['User-Agent'], 'CrewRouter-Desktop-Updater/27.0.0-beta.4');
  assert.ok(calls[0].options.signal);

  feed = MAC_STABLE_RELEASES;
  arm64.setConfig({ channel: 'stable', autoInstall: true });
  const stableArm = await arm64.checkNow();
  assert.equal(stableArm.latestVersion, '28.0.0');
  assert.equal(stableArm.downloadUrl, 'https://github.com/28-arm64.dmg');
  assert.equal(updater.checkCalls, 0, 'macOS never calls electron-updater checkForUpdates');
  assert.equal(updater.listenerCount('update-downloaded'), 0, 'macOS never subscribes to electron-updater');
  assert.throws(() => arm64.quitAndInstall(), /不支持/);

  feed = MAC_RELEASES;
  const x64 = createUpdateManager({ platform: 'darwin', arch: 'x64', isPackaged: true, appVersion: '27.0.0-beta.6', fetchImpl, electron });
  const x64State = await x64.checkForUpdates();
  assert.equal(x64State.downloadUrl, 'https://github.com/beta6-x64.dmg');

  const newerLocal = createUpdateManager({ platform: 'darwin', arch: 'arm64', isPackaged: true, appVersion: '30.0.0', fetchImpl });
  const newerState = await newerLocal.checkNow();
  assert.equal(newerState.latestVersion, '27.0.0-beta.6');
  assert.equal(newerState.hasUpdate, false);
  assert.equal(newerState.phase, 'up_to_date');

  const failing = createUpdateManager({ platform: 'darwin', arch: 'arm64', isPackaged: true, appVersion: '1.0.0', fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) });
  const failedState = await failing.checkNow();
  assert.equal(failedState.phase, 'error');
  assert.match(failedState.error, /403/);

  await arm64.openExternalUrl('https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.6');
  assert.deepEqual(electron.shell.opened, ['https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.6']);
  for (const bad of ['http://github.com/BloretCrew/CrewRouter', 'https://evil.com/download', 'https://github.com.evil.com/x', 'ftp://github.com/x', 'not a url', '', null]) {
    assert.throws(() => arm64.openExternalUrl(bad), /github\.com|链接/);
  }
});

test('unpackaged development mode disables checks and start without network or updater calls', async () => {
  let fetches = 0;
  const fetchImpl = async () => { fetches += 1; return { ok: true, json: async () => [] }; };
  const updater = new FakeAutoUpdater();
  const manager = createUpdateManager({ platform: 'darwin', arch: 'arm64', isPackaged: false, fetchImpl, autoUpdater: updater });
  const state = manager.getState();
  assert.equal(state.supported, false);
  assert.equal(state.reason, '开发模式不执行自动更新');
  assert.deepEqual(await manager.checkNow(), state);
  assert.deepEqual(await manager.checkForUpdates(), state);
  manager.start();
  manager.stop();
  assert.equal(fetches, 0);
  assert.equal(updater.checkCalls, 0);
});

test('setConfig validates strictly and persists to different store shapes', () => {
  const store = memorySettingsStore({ autoUpdate: { autoCheck: false, autoInstall: true, channel: 'stable' } });
  const manager = createUpdateManager({ platform: 'win32', arch: 'x64', isPackaged: true, appVersion: '1.0.0', autoUpdater: new FakeAutoUpdater(), store });
  assert.equal(manager.getState().autoCheck, false);
  assert.equal(manager.getState().autoInstall, true);
  assert.equal(manager.getState().channel, 'stable');
  for (const bad of [{ autoInstall: 'false' }, { autoCheck: 1 }, { channel: 'alpha' }, null, []]) {
    assert.throws(() => manager.setConfig(bad));
  }
  assert.equal(store.writes.length, 0, 'invalid config is not persisted');
  const updated = manager.setConfig({ autoCheck: true, channel: 'beta' });
  assert.equal(updated.autoCheck, true);
  assert.equal(updated.autoInstall, true);
  assert.equal(store.current().autoUpdate.channel, 'beta');

  const plainStore = { autoUpdate: { autoInstall: false } };
  const plain = createUpdateManager({ platform: 'win32', isPackaged: true, autoUpdater: new FakeAutoUpdater(), store: plainStore });
  plain.setConfig({ autoInstall: true });
  assert.equal(plainStore.autoUpdate.autoInstall, true);
});

test('electron-updater accessor channel latest is temporarily neutralized for GitHub tag lookup', async () => {
  class AccessorUpdater extends EventEmitter {
    constructor() { super(); this._channel = undefined; this.allowDowngrade = false; this.seenChannel = 'unset'; }
    get channel() { return this._channel; }
    set channel(value) { this._channel = value; this.allowDowngrade = true; }
    async checkForUpdates() {
      await new Promise((resolve) => setTimeout(resolve, 5));
      this.seenChannel = this.channel;
      this.emit('update-not-available', { version: '1.0.1' });
    }
  }
  const updater = new AccessorUpdater();
  const manager = createUpdateManager({ platform: 'win32', isPackaged: true, appVersion: '1.0.0', autoUpdater: updater });
  assert.equal(updater.channel, 'latest');
  assert.equal(updater.allowDowngrade, false);
  await manager.checkForUpdates();
  assert.equal(updater.seenChannel, null);
  assert.equal(updater.channel, 'latest');
  assert.equal(updater.allowDowngrade, false);
  manager.stop();
});

test('start and stop attach and remove autoUpdater listeners cleanly', () => {
  const updater = new FakeAutoUpdater();
  const manager = createUpdateManager({ platform: 'win32', arch: 'x64', isPackaged: true, autoUpdater: updater });
  manager.start();
  manager.start();
  assert.ok(updater.listenerCount('update-available') >= 1);
  manager.stop();
  assert.equal(updater.listenerCount('update-available'), 0);
  assert.equal(updater.listenerCount('error'), 0);
  manager.start();
  assert.ok(updater.listenerCount('update-available') >= 1);
  manager.stop();
});
