'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { classifySender, ALLOW, TRUST, registerIpc } = require('../src/app/ipc');
const { AppState } = require('../src/app/state');

const rendererEntry = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
const launcherUrl = pathToFileURL(rendererEntry).href;

function makeCtx() {
  const webContents = {};
  const mainWindow = { webContents, isDestroyed: () => false };
  const state = new AppState();
  return { ctx: { mainWindow, rendererEntry, state }, webContents, state };
}
const frame = (sender, url, isMainFrame = true) => ({ sender, senderFrame: { url, isMainFrame } });

test('launcher main frame is trusted; other files, subframes and foreign contents are not', () => {
  const { ctx, webContents, state } = makeCtx();
  assert.equal(classifySender(frame(webContents, launcherUrl), ctx), TRUST.LAUNCHER);
  assert.equal(classifySender(frame(webContents, launcherUrl + '?x=1'), ctx), TRUST.LAUNCHER);
  assert.equal(classifySender(frame({}, launcherUrl), ctx), null, '其他 webContents 不受信');
  assert.equal(classifySender(frame(webContents, pathToFileURL('/tmp/other.html').href), ctx), null);
  assert.equal(classifySender(frame(webContents, launcherUrl, false), ctx), null, '子帧不受信');
  assert.equal(classifySender({ sender: webContents, senderFrame: null }, ctx), null);
  state.set({ target: 'https://team.example', instance: { runtime: 'server' } });
  assert.equal(classifySender(frame(webContents, launcherUrl), ctx), TRUST.LAUNCHER, '连接进行中启动页仍可取消/查看状态');
});

test('connected consoles are classified by origin and runtime', () => {
  const { ctx, webContents, state } = makeCtx();
  assert.equal(classifySender(frame(webContents, 'https://team.example/console'), ctx), null, '未连接时任何 http 帧都不受信');
  state.set({ target: 'https://team.example', instance: { runtime: 'server', edition: 'team' } });
  assert.equal(classifySender(frame(webContents, 'https://team.example/console#x'), ctx), TRUST.REMOTE_CONSOLE);
  assert.equal(classifySender(frame(webContents, 'https://evil.example/console'), ctx), null);
  assert.equal(classifySender(frame(webContents, 'http://team.example/console'), ctx), null, '协议不同即不同 origin');
  state.set({ target: 'http://127.0.0.1:4321', instance: { runtime: 'desktop-local', edition: 'personal' } });
  assert.equal(classifySender(frame(webContents, 'http://127.0.0.1:4321/console'), ctx), TRUST.LOCAL_CONSOLE);
  assert.equal(classifySender(frame(webContents, 'http://127.0.0.1:4322/console'), ctx), null);
});

test('allow matrix exposes Desktop settings to every Desktop-opened console', () => {
  for (const [channel, audiences] of Object.entries(ALLOW)) {
    assert.equal(audiences.includes('launcher'), !channel.includes('client-config'), `${channel} 来源限制`);
  }
  const remoteOnly = Object.entries(ALLOW).filter(([, audiences]) => audiences.includes('remoteConsole')).map(([channel]) => channel).sort();
  assert.deepEqual(remoteOnly, ['desktop:check-update', 'desktop:delete-profile', 'desktop:get-client-config-target', 'desktop:get-diagnostics', 'desktop:get-settings', 'desktop:get-status', 'desktop:get-update-state', 'desktop:list-profiles', 'desktop:open-external', 'desktop:open-launcher', 'desktop:open-logs', 'desktop:open-update-external', 'desktop:quit', 'desktop:quit-and-install', 'desktop:rename-profile', 'desktop:restart-app', 'desktop:restart-local', 'desktop:save-settings', 'desktop:set-update-config', 'desktop:stop-local', 'desktop:switch-profile', 'desktop:write-client-config']);
});

test('registered handlers reject untrusted senders before touching actions', async () => {
  const { ctx, webContents, state } = makeCtx();
  const handlers = new Map();
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
  let quitCalls = 0;
  ctx.electron = { app: { quit: () => { quitCalls += 1; }, relaunch() {}, exit() {} } };
  ctx.connection = { listProfiles: () => [{ id: 'a', name: 'A', url: 'https://a.example' }], store: { rename() {}, getSettings: () => ({}) } };
  const calls = [];
  registerIpc({ ipcMain, ctx, actions: { showLauncher: async () => calls.push('launcher'), diagnostics: (audience) => ({ audience }), saveSettings: () => ({}), deleteProfile: () => [] } });
  assert.equal(handlers.size, Object.keys(ALLOW).length);
  await assert.rejects(handlers.get('desktop:get-status')(frame({}, launcherUrl)), /不可信/);
  assert.equal((await handlers.get('desktop:get-status')(frame(webContents, launcherUrl))).mode, 'idle');
  state.set({ target: 'https://team.example', instance: { runtime: 'server', edition: 'team' } });
  const remote = frame(webContents, 'https://team.example/console');
  assert.deepEqual(await handlers.get('desktop:list-profiles')(remote), [{ id: 'a', name: 'A', url: 'https://a.example' }]);
  assert.deepEqual((await handlers.get('desktop:get-settings')(remote)).settings, {});
  assert.deepEqual(await handlers.get('desktop:get-diagnostics')(remote), { audience: 'remoteConsole' });
  const status = await handlers.get('desktop:get-status')(remote);
  assert.equal('localServer' in status, false);
  await handlers.get('desktop:open-launcher')(remote);
  assert.deepEqual(calls, ['launcher']);
  await handlers.get('desktop:quit')(remote);
  assert.equal(quitCalls, 1);
});

test('update IPC channels use the guard and forward validated arguments', async () => {
  const { ctx, webContents } = makeCtx();
  const handlers = new Map();
  const calls = [];
  ctx.update = {
    getState: () => ({ phase: 'idle', channel: 'beta' }),
    setConfig: (config) => { calls.push(['config', config]); return { ...config }; },
    checkForUpdates: async () => { calls.push(['check']); return { phase: 'checking' }; },
    quitAndInstall: () => { calls.push(['quit']); return true; },
    openExternalUrl: (url) => { calls.push(['open', url]); return Promise.resolve(); },
  };
  registerIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, ctx, actions: {} });
  const event = frame(webContents, launcherUrl);
  assert.deepEqual(await handlers.get('desktop:get-update-state')(event), { phase: 'idle', channel: 'beta' });
  await handlers.get('desktop:set-update-config')(event, { autoInstall: true, channel: 'stable' });
  await handlers.get('desktop:check-update')(event);
  await handlers.get('desktop:quit-and-install')(event);
  await handlers.get('desktop:open-update-external')(event, 'https://github.com/BloretCrew/CrewRouter');
  assert.deepEqual(calls, [['config', { autoInstall: true, channel: 'stable' }], ['check'], ['quit'], ['open', 'https://github.com/BloretCrew/CrewRouter']]);
  await assert.rejects(handlers.get('desktop:set-update-config')(frame({}, launcherUrl), { autoInstall: true }), /不可信/);
});

test('client configuration IPC permits only the connected main frame and rechecks trust after dialogs', async () => {
  const { ctx, webContents, state } = makeCtx();
  const handlers = new Map();
  const calls = [];
  ctx.clientConfig = {
    getClientConfigTarget: (tool) => ({ path: tool, supported: true }),
    writeClientConfig: async (request, options) => { calls.push(request); state.set({ target: 'https://other.example' }); return options.isTrusted(); },
  };
  registerIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, ctx, actions: {} });
  const target = handlers.get('desktop:get-client-config-target');
  const write = handlers.get('desktop:write-client-config');
  await assert.rejects(target(frame(webContents, launcherUrl), 'claude'), /不可信/);
  state.set({ target: 'https://team.example', instance: { runtime: 'server' } });
  for (const event of [frame({}, 'https://team.example'), frame(webContents, 'https://evil.example'), frame(webContents, 'https://team.example', false)]) {
    await assert.rejects(write(event, {}), /不可信/);
  }
  assert.equal(calls.length, 0);
  const event = frame(webContents, 'https://team.example/console');
  webContents.mainFrame = event.senderFrame;
  await assert.rejects(target(frame(webContents, 'https://team.example/console'), 'claude'), /不可信/);
  assert.deepEqual(await target(event, 'claude'), { path: 'claude', supported: true });
  assert.equal(await write(event, { tool: 'claude' }), false);
});
