'use strict';

/**
 * GitHub Releases 自动更新模块测试
 *
 * 驱动真实 github-releases / tar-safe / updater / routes/update 代码；
 * 外部 HTTP 通过 transport / requestImpl 注入替身，文件系统、tar.gz 打包解压、
 * SHA-256 哈希、备份回滚与 Express 路由均为真实执行。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable } = require('stream');
const tar = require('tar-stream');

const {
  parseSemver,
  compareSemver,
  selectRelease,
  parseSha256Sums,
  createGitHubReleaseClient,
} = require('../utils/github-releases');
const { extractTarGzSafe, normalizeTarEntryName } = require('../utils/tar-safe');
const { createUpdater } = require('../utils/updater');

function tempDir(t, prefix = 'cr-upd-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function buildTarGzBuffer(entries) {
  const pack = tar.pack();
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    pack.on('data', c => chunks.push(c));
    pack.on('end', resolve);
    pack.on('error', reject);
  });
  for (const e of entries) {
    if (e.type && e.type !== 'file') {
      pack.entry({ name: e.name, type: e.type, linkname: e.linkname || '' }, null);
    } else {
      pack.entry({ name: e.name, type: 'file', mode: e.mode || 0o644 }, Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? ''));
    }
  }
  pack.finalize();
  await done;
  return zlib.gzipSync(Buffer.concat(chunks));
}

async function makeReleaseBundle({ version = '27.0.0-beta.6', files, extraEntries = [], tamperSums = false, omitSums = false } = {}) {
  const defaultFiles = {
    [`crewrouter-direct/dist/server.js`]: '// new server v2\n',
    [`crewrouter-direct/dist/package.json`]: JSON.stringify({ name: 'crewrouter', version, dependencies: { axios: '^1.0.0' } }, null, 2),
    [`crewrouter-direct/dist/model-trace-worker.js`]: '// new worker v2\n',
    [`crewrouter-direct/dist/config.example.json`]: '{"app":{}}\n',
    [`crewrouter-direct/dist/lang/zh.json`]: '{"newKey":"新值"}\n',
    [`crewrouter-direct/dist/public/index.html`]: '<html>new</html>\n',
    [`crewrouter-direct/dist/scripts/deploy-check.js`]: 'console.log("new script");\n',
    [`crewrouter-direct/start.sh`]: '#!/bin/bash\necho new-start\n',
  };
  const merged = { ...defaultFiles, ...(files || {}) };
  const entries = Object.entries(merged).map(([name, data]) => ({ name, data }));
  const archive = await buildTarGzBuffer([...entries, ...extraEntries]);
  const sha = crypto.createHash('sha256').update(archive).digest('hex');
  const tarName = `crewrouter-direct-${version}.tar.gz`;
  const sumsText = tamperSums
    ? `${'0'.repeat(64)}  ${tarName}\n`
    : `${sha}  ${tarName}\n`;

  const assets = [
    { id: 9001, name: tarName, size: archive.length, url: `https://api.github.com/repos/BloretCrew/CrewRouter/releases/assets/9001`, browser_download_url: `https://github.com/BloretCrew/CrewRouter/releases/download/v${version}/${tarName}` },
  ];
  if (!omitSums) {
    assets.push({ id: 9002, name: 'SHA256SUMS-server.txt', size: sumsText.length, url: 'https://api.github.com/repos/BloretCrew/CrewRouter/releases/assets/9002' });
  }
  return { archive, sumsText, assetName: tarName, assets };
}

function createMockTransport(handlers) {
  const calls = [];
  const transport = async (url, opts = {}) => {
    calls.push({ url, headers: { ...(opts.headers || {}) } });
    let matched = null;
    for (const [prefix, handler] of Object.entries(handlers)) {
      if (url === prefix || url.startsWith(prefix)) {
        matched = typeof handler === 'function' ? handler(url, opts, calls.length) : handler;
        break;
      }
    }
    if (!matched) throw new Error(`unexpected transport call: ${url}`);
    if (matched.error) throw new Error(matched.error);
    let stream;
    if (matched.chunks) {
      stream = Readable.from((async function* () { for (const c of matched.chunks) yield c; })());
    } else {
      stream = Readable.from(Buffer.isBuffer(matched.body) ? matched.body : Buffer.from(matched.body ?? ''));
    }
    return { status: matched.status || 200, headers: matched.headers || {}, stream, cleanup: () => {} };
  };
  return { transport, calls };
}

function writeInitialApp(appRoot, version = '27.0.0-beta.5') {
  fs.mkdirSync(appRoot, { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'server.js'), '// old server v1\n');
  fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'crewrouter', version, dependencies: { axios: '^1.0.0' } }, null, 2));
  fs.writeFileSync(path.join(appRoot, 'model-trace-worker.js'), '// old worker v1\n');
  fs.mkdirSync(path.join(appRoot, 'lang'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'lang', 'zh.json'), '{"old":true}\n');
  fs.writeFileSync(path.join(appRoot, 'config.json'), '{"secret":"keep-me"}\n', { mode: 0o600 });
  fs.mkdirSync(path.join(appRoot, 'data'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'data', 'keep.txt'), 'important-data');
  fs.mkdirSync(path.join(appRoot, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'node_modules', 'dep', 'index.js'), 'module.exports=1');
  fs.writeFileSync(path.join(path.dirname(appRoot), 'start.sh'), '#!/bin/bash\necho old-start\n', { mode: 0o755 });
}

function createHarness(t, opts = {}) {
  const root = tempDir(t);
  const appRoot = path.join(root, 'crewrouter-direct', 'dist');
  writeInitialApp(appRoot, opts.currentVersion || '27.0.0-beta.5');
  const stateDir = path.join(appRoot, 'data', 'updates');

  const version = opts.latestVersion || '27.0.0-beta.6';
  const releases = opts.releases || [{
    tag_name: `v${version}`,
    name: `CrewRouter ${version}`,
    prerelease: true,
    draft: false,
    html_url: `https://github.com/BloretCrew/CrewRouter/releases/tag/v${version}`,
    body: `Release notes for ${version}`,
    published_at: '2026-12-28T00:00:00Z',
    assets: opts.bundle ? opts.bundle.assets : [],
  }];

  const releaseClient = opts.releaseClient || createGitHubReleaseClient({
    cacheFile: path.join(stateDir, 'gh-cache.json'),
    repo: 'BloretCrew/CrewRouter',
    requestImpl: async () => ({ status: 200, etag: 'W/"test-etag"', data: releases }),
  });

  const restarted = [];
  const env = { ...(opts.env || {}) };
  const updater = createUpdater({
    env,
    stateDir,
    appRootOverride: appRoot,
    fromSourceOverride: opts.fromSourceOverride ?? false,
    isDocker: opts.isDocker ?? false,
    releaseClient,
    transport: opts.transport,
    runNpmImpl: opts.runNpmImpl,
    restartImpl: (dir) => restarted.push(dir),
  });

  return { root, appRoot, stateDir, updater, restarted, releaseClient };
}

function mockDownloadHandlers(bundle) {
  return {
    [`https://github.com/BloretCrew/CrewRouter/releases/download/v${bundle.assetName.replace(/^crewrouter-direct-|\.tar\.gz$/g, '')}/${bundle.assetName}`]: { status: 200, body: bundle.archive },
    'https://api.github.com/repos/BloretCrew/CrewRouter/releases/assets/9001': { status: 200, body: bundle.archive },
    'https://api.github.com/repos/BloretCrew/CrewRouter/releases/assets/9002': { status: 200, body: bundle.sumsText },
  };
}

test('完整 semver 预发布比较：beta.5 < beta.6 < 正式版，标识符规则符合 semver', () => {
  assert.ok(parseSemver('v27.0.0-beta.6'));
  assert.equal(parseSemver('not-a-version'), null);
  assert.equal(compareSemver('27.0.0-beta.5', '27.0.0-beta.6'), -1);
  assert.equal(compareSemver('27.0.0-beta.6', '27.0.0-beta.5'), 1);
  assert.equal(compareSemver('27.0.0-beta.6', '27.0.0'), -1);
  assert.equal(compareSemver('27.0.0', '27.0.0-beta.6'), 1);
  assert.equal(compareSemver('27.0.0+build.1', '27.0.0+build.2'), 0);
  assert.ok(compareSemver('1.0.0-alpha', '1.0.0-alpha.1') < 0);
  assert.ok(compareSemver('1.0.0-alpha.beta', '1.0.0-beta') < 0);
  assert.ok(compareSemver('1.0.0-rc.1', '1.0.0-rc.2') < 0);
  assert.equal(compareSemver('27.0.0-beta.5', '27.0.0-beta.5'), 0);
});

test('selectRelease 按渠道过滤 draft / prerelease，乱序列表按 semver 取最高', () => {
  const list = [
    { tag_name: 'v27.0.0-beta.4', prerelease: true },
    { tag_name: 'v27.0.0-beta.10', prerelease: true },
    { tag_name: 'v27.0.0-beta.6', prerelease: true, draft: true },
    { tag_name: 'v26.9.0', prerelease: false },
    { tag_name: 'v27.0.0-beta.5', prerelease: true },
    { tag_name: 'nightly-build', prerelease: true },
  ];
  assert.equal(selectRelease(list, { channel: 'beta' }).version, '27.0.0-beta.10');
  assert.equal(selectRelease(list, { channel: 'stable' }).version, '26.9.0');
  const newerStable = [...list, { tag_name: 'v28.0.0', prerelease: false }];
  assert.equal(selectRelease(newerStable, { channel: 'beta' }).version, '28.0.0');
  assert.equal(selectRelease([{ tag_name: 'v1.0.0', prerelease: true, draft: true }], { channel: 'beta' }), null);
});

test('GitHub 客户端 ETag 304 缓存与网络失败磁盘降级', async t => {
  const cacheFile = path.join(tempDir(t), 'gh-cache.json');
  const calls = [];
  const data = [{ tag_name: 'v27.0.0-beta.6', prerelease: true, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.6' }];
  let mode = 'ok';
  const requestImpl = async (url, { headers }) => {
    calls.push({ url, headers });
    if (mode === 'fail') throw new Error('rate limit / network down');
    if (mode === '304' && headers['If-None-Match'] === 'W/"v1"') return { status: 304, etag: 'W/"v1"', data: null };
    return { status: 200, etag: 'W/"v1"', data };
  };
  const client = createGitHubReleaseClient({ cacheFile, repo: 'BloretCrew/CrewRouter', requestImpl });
  const r1 = await client.listReleases();
  assert.equal(r1.fromCache, false);
  assert.equal(r1.releases[0].version, '27.0.0-beta.6');

  mode = '304';
  const r2 = await client.listReleases({ force: true });
  assert.equal(r2.notModified, true);
  assert.equal(r2.releases[0].version, '27.0.0-beta.6');
  assert.equal(calls[1].headers['If-None-Match'], 'W/"v1"');

  // 新实例（无内存缓存）从磁盘缓存恢复并在网络失败时降级返回
  mode = 'fail';
  const client2 = createGitHubReleaseClient({ cacheFile, repo: 'BloretCrew/CrewRouter', requestImpl });
  const r3 = await client2.listReleases({ force: true });
  assert.equal(r3.stale, true);
  assert.equal(r3.releases[0].version, '27.0.0-beta.6');
});

test('安全 tar 解压：正常包落盘成功；路径穿越、绝对路径、反斜杠、symlink、hardlink 全部拒绝', async t => {
  const base = tempDir(t);
  const okTar = path.join(base, 'ok.tar.gz');
  fs.writeFileSync(okTar, await buildTarGzBuffer([
    { name: 'crewrouter-direct/dist/server.js', data: 'ok' },
    { name: './crewrouter-direct/dist/package.json', data: '{}' },
  ]));
  const dest = path.join(base, 'ok-out');
  await extractTarGzSafe(okTar, dest);
  assert.equal(fs.readFileSync(path.join(dest, 'crewrouter-direct/dist/server.js'), 'utf8'), 'ok');

  const badCases = [
    [{ name: 'crewrouter-direct/../../evil.txt', data: 'bad' }],
    [{ name: '/tmp/cr-abs-evil-should-not-exist.txt', data: 'bad' }],
    [{ name: 'crewrouter-direct\\..\\evil.txt', data: 'bad' }],
    [{ name: 'crewrouter-direct/link', type: 'symlink', linkname: '../../outside' }],
    [{ name: 'crewrouter-direct/hard', type: 'link', linkname: '../outside' }],
    [{ name: 'crewrouter-direct/dup', data: '1' }, { name: 'crewrouter-direct/dup', data: '2' }],
  ];
  for (let i = 0; i < badCases.length; i++) {
    const p = path.join(base, `bad-${i}.tar.gz`);
    fs.writeFileSync(p, await buildTarGzBuffer(badCases[i]));
    const out = path.join(base, `bad-out-${i}`);
    await assert.rejects(extractTarGzSafe(p, out), /tar|路径|条目|链接/);
    assert.equal(fs.existsSync(out), false, `失败解压目录应被清理: ${out}`);
  }
  assert.equal(fs.existsSync(path.join(base, 'evil.txt')), false);
  assert.equal(fs.existsSync('/tmp/cr-abs-evil-should-not-exist.txt'), false);
  assert.throws(() => normalizeTarEntryName('a/../b'), /路径段/);
});

test('下载跟随白名单 302 跳转并跨域剥离 Authorization；拒绝非白名单域名/http/超跳数/超大包', async t => {
  const root = tempDir(t);
  const stateDir = path.join(root, 'state');
  const payload = Buffer.from('x'.repeat(2048));

  // 1) 合法跳转：api.github.com -> objects.githubusercontent.com，Authorization 只在首跳携带
  const okMock = createMockTransport({
    'https://api.github.com/repos/x/y/releases/assets/1': {
      status: 302,
      headers: { location: 'https://objects.githubusercontent.com/github-production-release-asset/abc?token=xyz' },
    },
    'https://objects.githubusercontent.com/': { status: 200, body: payload },
  });
  const u1 = createUpdater({ env: { CR_UPDATE_GITHUB_TOKEN: 'secret-gh-token' }, stateDir, transport: okMock.transport });
  const okFile = path.join(root, 'ok.tar.gz');
  const r1 = await u1.downloadPackage({ url: 'https://api.github.com/repos/x/y/releases/assets/1' }, okFile);
  assert.equal(r1.size, payload.length);
  assert.equal(okMock.calls.length, 2);
  assert.equal(okMock.calls[0].headers.Authorization, 'Bearer secret-gh-token');
  assert.equal(okMock.calls[1].headers.Authorization, undefined, '跨域跳转不得携带 Authorization');
  assert.ok(fs.existsSync(okFile));

  // 2) 拒绝跳转到非白名单域名（在发起第二跳请求前拦截）
  const evilMock = createMockTransport({
    'https://api.github.com/': { status: 302, headers: { location: 'https://evil.example.com/payload.tar.gz' } },
  });
  const u2 = createUpdater({ env: { CR_UPDATE_GITHUB_TOKEN: 'tok' }, stateDir: path.join(root, 's2'), transport: evilMock.transport });
  await assert.rejects(u2.downloadPackage('https://api.github.com/a', path.join(root, 'bad1.tar.gz')), /白名单|允许范围/);
  assert.equal(evilMock.calls.length, 1);

  // 3) 拒绝 http:// 降级跳转
  const httpMock = createMockTransport({
    'https://github.com/': { status: 302, headers: { location: 'http://github.com/insecure' } },
  });
  const u3 = createUpdater({ env: {}, stateDir: path.join(root, 's3'), transport: httpMock.transport });
  await assert.rejects(u3.downloadPackage('https://github.com/a', path.join(root, 'bad2.tar.gz')), /HTTPS/);
  assert.equal(httpMock.calls.length, 1);

  // 4) 超过 5 跳重定向上限
  const loopMock = createMockTransport({
    'https://github.com/loop': { status: 302, headers: { location: 'https://github.com/loop2' } },
    'https://github.com/loop2': { status: 302, headers: { location: 'https://github.com/loop' } },
  });
  const u4 = createUpdater({ env: {}, stateDir: path.join(root, 's4'), transport: loopMock.transport });
  await assert.rejects(u4.downloadPackage('https://github.com/loop', path.join(root, 'bad3.tar.gz')), /重定向次数超过上限/);

  // 5) 超过 32 MiB 流式上限
  const bigChunk = Buffer.alloc(4 * 1024 * 1024, 65);
  const bigMock = createMockTransport({
    'https://api.github.com/': { status: 200, chunks: Array.from({ length: 10 }, () => bigChunk) },
  });
  const u5 = createUpdater({ env: {}, stateDir: path.join(root, 's5'), transport: bigMock.transport });
  await assert.rejects(u5.downloadPackage('https://api.github.com/big', path.join(root, 'big.tar.gz')), /32 MiB|失败/);
  assert.equal(fs.existsSync(path.join(root, 'big.tar.gz')), false);
});

test('下载地址回退：browserDownloadUrl 失败（如私有仓库 404）自动回退到 asset API url', async t => {
  const bundle = await makeReleaseBundle();
  const asset = bundle.assets[0];
  const mock = createMockTransport({
    'https://github.com/': { status: 404, body: 'Not Found' },
    'https://api.github.com/': { status: 200, body: bundle.archive },
  });
  const u = createUpdater({ env: {}, stateDir: tempDir(t), transport: mock.transport });
  const dest = path.join(tempDir(t), 'fallback.tar.gz');
  const r = await u.downloadPackage(asset, dest);
  assert.equal(r.size, bundle.archive.length);
  assert.equal(mock.calls.length, 2);
  assert.equal(mock.calls[0].url, asset.browser_download_url);
  assert.equal(mock.calls[1].url, asset.url);
});

test('applyUpdate 完整闭环：SHA256 校验 + tar.gz 覆盖 model-trace-worker/lang 等 + 保留配置数据 + 重启调用', async t => {
  const bundle = await makeReleaseBundle();
  const { transport } = createMockTransport(mockDownloadHandlers(bundle));
  const h = createHarness(t, { bundle, transport });

  const res = await h.updater.applyUpdate();
  assert.equal(res.success, true);
  assert.equal(res.fromVersion, '27.0.0-beta.5');
  assert.equal(res.toVersion, '27.0.0-beta.6');
  await new Promise(r => setImmediate(r));

  assert.equal(fs.readFileSync(path.join(h.appRoot, 'server.js'), 'utf8'), '// new server v2\n');
  assert.equal(fs.readFileSync(path.join(h.appRoot, 'model-trace-worker.js'), 'utf8'), '// new worker v2\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.appRoot, 'lang/zh.json'), 'utf8')).newKey, '新值');
  assert.ok(fs.existsSync(path.join(h.appRoot, 'public/index.html')));
  assert.ok(fs.existsSync(path.join(h.appRoot, 'scripts/deploy-check.js')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.appRoot, 'package.json'), 'utf8')).version, '27.0.0-beta.6');

  // 保留项未被覆盖
  assert.equal(fs.readFileSync(path.join(h.appRoot, 'config.json'), 'utf8'), '{"secret":"keep-me"}\n');
  assert.equal(fs.readFileSync(path.join(h.appRoot, 'data/keep.txt'), 'utf8'), 'important-data');
  assert.ok(fs.existsSync(path.join(h.appRoot, 'node_modules/dep/index.js')));

  // 上级 start.sh 已更新；重启回调已触发
  assert.match(fs.readFileSync(path.join(h.root, 'crewrouter-direct', 'start.sh'), 'utf8'), /new-start/);
  assert.deepEqual(h.restarted, [h.appRoot]);
  assert.equal(h.updater.getStatus().phase, 'restarting');
});

test('applyUpdate 安全拒绝：SHA256 篡改或 Release 缺少校验文件时不修改现有程序', async t => {
  const badBundle = await makeReleaseBundle({ tamperSums: true });
  const m1 = createMockTransport(mockDownloadHandlers(badBundle));
  const h1 = createHarness(t, { bundle: badBundle, transport: m1.transport });
  await assert.rejects(h1.updater.applyUpdate(), /SHA256 校验失败/);
  assert.equal(fs.readFileSync(path.join(h1.appRoot, 'server.js'), 'utf8'), '// old server v1\n');
  assert.equal(h1.updater.getStatus().phase, 'error');

  const noSumsBundle = await makeReleaseBundle({ omitSums: true });
  const m2 = createMockTransport(mockDownloadHandlers(noSumsBundle));
  const h2 = createHarness(t, { bundle: noSumsBundle, transport: m2.transport });
  await assert.rejects(h2.updater.applyUpdate(), /SHA256SUMS-server\.txt/);
  assert.equal(fs.readFileSync(path.join(h2.appRoot, 'server.js'), 'utf8'), '// old server v1\n');
});

test('applyUpdate 在 npm install 失败时完整回滚旧文件并清除新增目录', async t => {
  const bundle = await makeReleaseBundle({
    files: {
      'crewrouter-direct/dist/package.json': JSON.stringify({ name: 'crewrouter', version: '27.0.0-beta.6', dependencies: { axios: '^2.0.0', newdep: '1.0.0' } }, null, 2),
    },
  });
  const { transport } = createMockTransport(mockDownloadHandlers(bundle));
  let npmCalls = 0;
  const h = createHarness(t, {
    bundle,
    transport,
    runNpmImpl: async () => {
      npmCalls++;
      throw new Error('npm registry unreachable');
    },
  });

  await assert.rejects(h.updater.applyUpdate(), /npm registry unreachable/);
  assert.equal(npmCalls, 1);
  // 已回滚
  assert.equal(fs.readFileSync(path.join(h.appRoot, 'server.js'), 'utf8'), '// old server v1\n');
  assert.equal(fs.readFileSync(path.join(h.appRoot, 'model-trace-worker.js'), 'utf8'), '// old worker v1\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.appRoot, 'package.json'), 'utf8')).dependencies.axios, '^1.0.0');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.appRoot, 'lang/zh.json'), 'utf8')), { old: true });
  assert.equal(fs.existsSync(path.join(h.appRoot, 'scripts')), false, '失败更新新增的 scripts 目录应被回滚清除');
  assert.equal(fs.existsSync(path.join(h.appRoot, 'public/index.html')), false);
  assert.match(fs.readFileSync(path.join(h.root, 'crewrouter-direct', 'start.sh'), 'utf8'), /old-start/);
  assert.equal(h.restarted.length, 0);
});

test('配置持久化、字段校验与独立实例重读；CR_UPDATE_CHANNEL 锁定', t => {
  const dir = tempDir(t);
  const u1 = createUpdater({ env: {}, stateDir: dir, appRootOverride: null, fromSourceOverride: true });
  const def = u1.getConfig();
  assert.equal(def.autoInstall, false);
  assert.equal(def.channel, 'beta');
  assert.equal(def.checkIntervalHours, 6);

  const next = u1.updateConfig({ autoInstall: true, channel: 'stable', checkIntervalHours: 12 });
  assert.equal(next.autoInstall, true);
  assert.equal(next.channel, 'stable');
  assert.equal(next.checkIntervalHours, 12);

  const u2 = createUpdater({ env: {}, stateDir: dir, fromSourceOverride: true });
  assert.deepEqual(u2.getConfig().autoInstall, true);
  assert.equal(u2.getConfig().channel, 'stable');
  assert.equal(u2.getConfig().checkIntervalHours, 12);
  // 权限 0600
  const mode = fs.statSync(path.join(dir, 'update-config.json')).mode & 0o777;
  assert.equal(mode, 0o600);

  for (const bad of [
    { autoInstall: 'yes' },
    { channel: 'nightly' },
    { checkIntervalHours: 0 },
    { checkIntervalHours: 73 },
    { checkIntervalHours: 1.5 },
    { checkIntervalHours: '6' },
  ]) {
    assert.throws(() => u1.updateConfig(bad), err => err.statusCode === 400);
  }

  const uEnv = createUpdater({ env: { CR_UPDATE_CHANNEL: 'stable' }, stateDir: tempDir(t), fromSourceOverride: true });
  assert.equal(uEnv.getConfig().channel, 'stable');
  assert.throws(() => uEnv.updateConfig({ channel: 'beta' }), err => err.statusCode === 400);
});

test('Docker / 源码 / CR_DISABLE_AUTO_UPDATE / desktop-local 下 canApply=false，但仍可检查并返回 GitHub 链接', async t => {
  const bundle = await makeReleaseBundle({ version: '27.0.0-beta.99' });
  const cases = [
    { name: 'docker', opts: { isDocker: true }, env: {} },
    { name: 'source', opts: { fromSourceOverride: true }, env: {} },
    { name: 'disabled-env', opts: {}, env: { CR_DISABLE_AUTO_UPDATE: '1' } },
    { name: 'desktop-local', opts: {}, env: { CR_RUNTIME: 'desktop-local' } },
  ];
  for (const c of cases) {
    const h = createHarness(t, { bundle, latestVersion: '27.0.0-beta.99', transport: createMockTransport(mockDownloadHandlers(bundle)).transport, ...c.opts, env: c.env });
    const info = h.updater.getRuntimeInfo();
    assert.equal(info.canApply, false, c.name);
    assert.ok(info.reason, c.name);
    const check = await h.updater.checkForUpdate();
    assert.equal(check.canApply, false);
    assert.equal(check.hasUpdate, true);
    assert.equal(check.htmlUrl, 'https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.99');
    await assert.rejects(h.updater.applyUpdate(), err => err.statusCode === 400);
  }
});

test('调度器定时器启停/间隔重排、autoInstall 开关与失败 2 次熔断；手动一键更新不受开关限制', async t => {
  const bundle = await makeReleaseBundle({
    files: {
      'crewrouter-direct/dist/package.json': JSON.stringify({ name: 'crewrouter', version: '27.0.0-beta.6', dependencies: { axios: '^2.0.0' } }, null, 2),
    },
  });
  const { transport } = createMockTransport(mockDownloadHandlers(bundle));
  const timeouts = [];
  const intervals = [];
  const cleared = [];
  let npmCalls = 0;
  let failNpm = true;
  const dir = tempDir(t);
  const appRoot = path.join(dir, 'crewrouter-direct', 'dist');
  writeInitialApp(appRoot);

  const updater = createUpdater({
    env: {},
    stateDir: path.join(appRoot, 'data', 'updates'),
    appRootOverride: appRoot,
    fromSourceOverride: false,
    isDocker: false,
    transport,
    releaseClient: createGitHubReleaseClient({
      cacheFile: path.join(dir, 'gh.json'),
      requestImpl: async () => ({
        status: 200,
        data: [{
          tag_name: 'v27.0.0-beta.6', prerelease: true,
          html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.6',
          assets: bundle.assets,
        }],
      }),
    }),
    runNpmImpl: async () => { npmCalls++; if (failNpm) throw new Error('simulated npm failure'); },
    restartImpl: () => {},
    setTimeoutFn: (fn, ms) => { const h = { fn, ms, unref() { this.unreffed = true; } }; timeouts.push(h); return h; },
    setIntervalFn: (fn, ms) => { const h = { fn, ms, unref() { this.unreffed = true; } }; intervals.push(h); return h; },
    clearTimeoutFn: h => cleared.push(['timeout', h.ms]),
    clearIntervalFn: h => cleared.push(['interval', h.ms]),
  });

  assert.equal(updater.start(), true);
  assert.equal(updater.start(), false, '重复 start 幂等');
  assert.equal(timeouts[0].ms, 2 * 60 * 1000);
  assert.equal(intervals[0].ms, 6 * 3600 * 1000);
  assert.equal(timeouts[0].unreffed, true);
  updater.updateConfig({ checkIntervalHours: 3 });
  assert.equal(intervals.at(-1).ms, 3 * 3600 * 1000);

  // 开关关闭（默认 false）：只检查不安装
  const r0 = await updater.runScheduledCheck();
  assert.equal(r0.autoInstall, false);
  assert.equal(r0.hasUpdate, true);
  assert.equal(npmCalls, 0);

  // 开启 autoInstall：自动尝试安装，连续失败 2 次后第 3 次熔断不再执行 npm
  updater.updateConfig({ autoInstall: true });
  const r1 = await updater.runScheduledCheck();
  assert.equal(r1.error, 'simulated npm failure');
  assert.equal(updater.getConfig().autoFailCount, 1);
  const r2 = await updater.runScheduledCheck();
  assert.equal(r2.error, 'simulated npm failure');
  assert.equal(updater.getConfig().autoFailCount, 2);
  const r3 = await updater.runScheduledCheck();
  assert.equal(r3.skipped, 'circuit-breaker');
  assert.equal(npmCalls, 2, '熔断后不再自动执行 npm install');

  // 管理员手动一键更新不受 autoInstall 开关与熔断限制
  failNpm = false;
  updater.updateConfig({ autoInstall: false });
  const manual = await updater.applyUpdate();
  assert.equal(manual.success, true);
  assert.equal(npmCalls, 3);

  updater.stop();
  assert.ok(cleared.length >= 2);
  assert.equal(updater.isSchedulerRunning(), false);
});

test('checkForUpdate 使用磁盘缓存/降级，stable 渠道在仅有 beta Release 时返回 noReleaseForChannel', async t => {
  const bundle = await makeReleaseBundle({ version: '27.0.0-beta.99' });
  const dir = tempDir(t);
  const releaseClient = createGitHubReleaseClient({
    cacheFile: path.join(dir, 'gh.json'),
    requestImpl: async () => ({
      status: 200,
      etag: 'W/"r1"',
      data: [{ tag_name: 'v27.0.0-beta.99', prerelease: true, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.99', assets: bundle.assets }],
    }),
  });
  const u = createUpdater({ env: {}, stateDir: dir, fromSourceOverride: true, releaseClient });
  const rBeta = await u.checkForUpdate();
  assert.equal(rBeta.hasUpdate, true);
  assert.equal(rBeta.channel, 'beta');
  assert.equal(rBeta.autoInstall, false);
  assert.equal(rBeta.canApply, false);
  assert.ok(rBeta.htmlUrl);

  u.updateConfig({ channel: 'stable' });
  const rStable = await u.checkForUpdate();
  assert.equal(rStable.noReleaseForChannel, true);
  assert.equal(rStable.hasUpdate, false);
});

test('真实 Express 挂载 update 路由：GET/PUT /config 200 与 400、/check 与 /status 返回结构，且保留管理员鉴权中间件', async t => {
  const express = require('express');
  const pathMod = require('path');
  const updaterPath = require.resolve('../utils/updater');
  const authPath = require.resolve('../middleware/auth');
  const routePath = require.resolve('../routes/update');
  const realAuth = require(authPath);

  const savedCache = new Map([updaterPath, authPath, routePath].map(p => [p, require.cache[p]]));
  t.after(() => {
    for (const [p, entry] of savedCache) {
      if (entry) require.cache[p] = entry; else delete require.cache[p];
    }
  });

  const stateDir = tempDir(t);
  const appRoot = path.join(stateDir, 'app');
  writeInitialApp(appRoot);
  const testUpdater = createUpdater({
    env: {},
    stateDir,
    appRootOverride: appRoot,
    fromSourceOverride: true,
    releaseClient: createGitHubReleaseClient({
      cacheFile: path.join(stateDir, 'gh.json'),
      requestImpl: async () => ({
        status: 200,
        data: [{ tag_name: 'v27.0.0-beta.99', prerelease: true, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.99', assets: [] }],
      }),
    }),
  });

  // 只替换鉴权依赖以绕过 Postgres 会话查询；被测路由、校验与 updater 均为真实实现
  require.cache[updaterPath] = { id: updaterPath, filename: updaterPath, loaded: true, exports: testUpdater };
  require.cache[authPath] = {
    id: authPath,
    filename: authPath,
    loaded: true,
    exports: {
      requireAuth: (req, res, next) => req.headers['x-test-auth'] === 'admin' ? next() : res.status(401).json({ error: '请先登录' }),
      requireAdmin: (req, res, next) => next(),
    },
  };
  delete require.cache[routePath];
  const router = require(routePath);

  // 确认原路由文件挂载了 requireAuth 与 requireAdmin 守卫（2 个 handler 以上）
  const checkLayer = router.stack.find(l => l.route?.path === '/check' && l.route?.methods?.get);
  assert.ok(checkLayer.route.stack.length >= 3, 'check 路由应挂 requireAuth + requireAdmin + handler');
  assert.equal(checkLayer.route.stack[0].handle.name, 'requireAuth');
  assert.equal(checkLayer.route.stack[1].handle.name, 'requireAdmin');
  assert.ok(realAuth.requireAuth);

  const app = express();
  app.use(express.json());
  app.use('/api/admin/update', router);
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/admin/update`;

  const unauth = await fetch(`${base}/config`);
  assert.equal(unauth.status, 401);

  const getCfg = await fetch(`${base}/config`, { headers: { 'x-test-auth': 'admin' } });
  assert.equal(getCfg.status, 200);
  const cfg = await getCfg.json();
  assert.equal(cfg.autoInstall, false);
  assert.equal(cfg.channel, 'beta');

  const putOk = await fetch(`${base}/config`, {
    method: 'PUT',
    headers: { 'x-test-auth': 'admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ autoInstall: true, channel: 'stable', checkIntervalHours: 8 }),
  });
  assert.equal(putOk.status, 200);
  assert.equal((await putOk.json()).checkIntervalHours, 8);

  for (const bad of [{ channel: 'canary' }, { checkIntervalHours: 0 }, { checkIntervalHours: 100 }, { autoInstall: 1 }, { unknownField: true }]) {
    const r = await fetch(`${base}/config`, {
      method: 'PUT',
      headers: { 'x-test-auth': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify(bad),
    });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }

  // 切回 beta 后检查接口
  await fetch(`${base}/config`, {
    method: 'PUT',
    headers: { 'x-test-auth': 'admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'beta', autoInstall: false }),
  });
  const chk = await fetch(`${base}/check`, { headers: { 'x-test-auth': 'admin' } });
  assert.equal(chk.status, 200);
  const chkJson = await chk.json();
  assert.equal(chkJson.channel, 'beta');
  assert.equal(chkJson.autoInstall, false);
  assert.equal(typeof chkJson.canApply, 'boolean');
  assert.equal(chkJson.latestVersion, '27.0.0-beta.99');
  assert.ok(chkJson.htmlUrl.startsWith('https://github.com/'));

  const st = await (await fetch(`${base}/status`, { headers: { 'x-test-auth': 'admin' } })).json();
  assert.equal(st.channel, 'beta');
  assert.ok('autoInstall' in st && 'canApply' in st && 'htmlUrl' in st);
});
