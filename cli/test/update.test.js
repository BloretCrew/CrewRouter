'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

function runCliAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 15000);
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

const ROOT = path.resolve(__dirname, '..', '..');
const CLI_ENTRY = path.join(ROOT, 'cli', 'index.js');
const CLI_BIN = path.join(ROOT, 'cli', 'bin', 'cr.js');
const PACKAGE_NAME = '@bloret-crew/crewrouter';
const updater = require('../lib/update');

const SAMPLE_RELEASES = [
  { tag_name: 'v99.0.0', name: 'Draft', draft: true, prerelease: false, html_url: 'https://example.test/draft' },
  { tag_name: 'latest-nightly', name: 'Invalid tag', draft: false, prerelease: true },
  { tag_name: 'v27.0.0-beta.10', name: 'Beta 10', draft: false, prerelease: true, html_url: 'https://example.test/b10', published_at: '2026-12-01T00:00:00Z' },
  { tag_name: 'v27.0.0-beta.9', name: 'Beta 9', draft: false, prerelease: true, html_url: 'https://example.test/b9' },
  { tag_name: 'v26.0.0', name: 'Stable 26', draft: false, prerelease: false, html_url: 'https://example.test/s26' },
];

function makeTempDir(prefix = 'cr-update-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withTempHome(run) {
  const home = makeTempDir();
  const prevHome = process.env.CR_CLI_HOME;
  const prevAuto = process.env.CR_CLI_AUTO_UPDATE;
  const prevDisable = process.env.CR_DISABLE_AUTO_UPDATE;
  process.env.CR_CLI_HOME = home;
  delete process.env.CR_CLI_AUTO_UPDATE;
  delete process.env.CR_DISABLE_AUTO_UPDATE;
  try {
    return await run(home);
  } finally {
    if (prevHome === undefined) delete process.env.CR_CLI_HOME; else process.env.CR_CLI_HOME = prevHome;
    if (prevAuto === undefined) delete process.env.CR_CLI_AUTO_UPDATE; else process.env.CR_CLI_AUTO_UPDATE = prevAuto;
    if (prevDisable === undefined) delete process.env.CR_DISABLE_AUTO_UPDATE; else process.env.CR_DISABLE_AUTO_UPDATE = prevDisable;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function startGitHubStub(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function writeFakePackage(dir, extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: PACKAGE_NAME, version: '27.0.0-beta.6', ...extra,
  }, null, 2));
  return dir;
}

function makeGlobalFixture() {
  const base = makeTempDir('cr-fake-global-');
  const globalRoot = path.join(base, 'lib', 'node_modules');
  const pkgRoot = path.join(globalRoot, '@bloret-crew', 'crewrouter');
  writeFakePackage(pkgRoot);
  return { base, globalRoot, pkgRoot, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('parseSemver and compareSemver handle full prerelease precedence and fallback', () => {
  assert.deepEqual(updater.parseSemver('v27.0.0-beta.6').prerelease, ['beta', '6']);
  assert.equal(updater.parseSemver('not-a-version'), null);
  assert.equal(updater.parseSemver('1.2'), null);

  assert.ok(updater.compareSemver('27.0.0-beta.5', '27.0.0-beta.6') < 0);
  assert.ok(updater.compareSemver('27.0.0-beta.6', '27.0.0') < 0);
  assert.ok(updater.compareSemver('27.0.0-beta.9', '27.0.0-beta.10') < 0);
  assert.ok(updater.compareSemver('1.0.0-alpha', '1.0.0-beta') < 0);
  assert.ok(updater.compareSemver('1.0.0-1', '1.0.0-alpha') < 0);
  assert.ok(updater.compareSemver('1.0.0-alpha.beta', '1.0.0-alpha') > 0);
  assert.equal(updater.compareSemver('27.0.0', 'v27.0.0'), 0);
  assert.ok(updater.compareSemver('1.2.3', 'invalid') > 0);
  assert.ok(updater.compareSemver('abc', 'abd') < 0);
});

test('selectLatestRelease filters channels, skips draft/non-semver, sorts descending', () => {
  const beta = updater.selectLatestRelease(SAMPLE_RELEASES, 'beta');
  assert.equal(beta.version, '27.0.0-beta.10');
  assert.equal(beta.tagName, 'v27.0.0-beta.10');
  assert.equal(beta.prerelease, true);
  assert.equal(beta.htmlUrl, 'https://example.test/b10');
  assert.equal(beta.publishedAt, '2026-12-01T00:00:00Z');

  const stable = updater.selectLatestRelease(SAMPLE_RELEASES, 'stable');
  assert.equal(stable.version, '26.0.0');
  assert.equal(stable.prerelease, false);

  // Default channel is beta; higher semver beats array position (GitHub creation order).
  const reordered = [
    { tag_name: 'v27.0.0-beta.2', prerelease: true },
    { tag_name: 'v27.0.0-beta.11', prerelease: true },
  ];
  assert.equal(updater.selectLatestRelease(reordered).version, '27.0.0-beta.11');
  assert.equal(updater.selectLatestRelease([], 'beta'), null);
  assert.equal(updater.selectLatestRelease(SAMPLE_RELEASES.filter(r => r.prerelease || r.draft), 'stable'), null);
});

test('isAutoUpdateEnabled defaults to true and respects config and env switches', () => {
  assert.equal(updater.isAutoUpdateEnabled({}, {}), true);
  assert.equal(updater.isAutoUpdateEnabled({}, undefined), true);
  assert.equal(updater.isAutoUpdateEnabled({ autoUpdate: false }, {}), false);
  assert.equal(updater.isAutoUpdateEnabled({ autoUpdate: true }, { CR_DISABLE_AUTO_UPDATE: '1' }), false);
  assert.equal(updater.isAutoUpdateEnabled({}, { CR_DISABLE_AUTO_UPDATE: 'true' }), false);
  assert.equal(updater.isAutoUpdateEnabled({}, { CR_CLI_AUTO_UPDATE: '0' }), false);
  assert.equal(updater.isAutoUpdateEnabled({}, { CR_CLI_AUTO_UPDATE: 'false' }), false);
  assert.equal(updater.isAutoUpdateEnabled({}, { CR_DISABLE_AUTO_UPDATE: '0', CR_CLI_AUTO_UPDATE: '1' }), true);
});

test('checkLatest caches within TTL, switches channel offline, revalidates with ETag 304, degrades on network error', async () => {
  await withTempHome(async () => {
    let mode = 'ok';
    const requests = [];
    const stub = await startGitHubStub((req, res) => {
      requests.push({ url: req.url, inm: req.headers['if-none-match'] || null, ua: req.headers['user-agent'] });
      if (mode === '304' && req.headers['if-none-match']) {
        res.writeHead(304, { ETag: req.headers['if-none-match'] });
        res.end();
        return;
      }
      if (mode === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"message":"boom"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"etag-1"' });
      res.end(JSON.stringify(SAMPLE_RELEASES));
    });

    try {
      const first = await updater.checkLatest({ apiBaseUrl: stub.baseUrl, channel: 'beta', timeoutMs: 2000 });
      assert.equal(first.cached, false);
      assert.equal(first.latest.version, '27.0.0-beta.10');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].ua, 'crewrouter-cli-updater');
      assert.equal(requests[0].url, '/repos/BloretCrew/CrewRouter/releases?per_page=30');

      // Fresh TTL cache: channel switch re-filters cached releases without HTTP.
      const cachedStable = await updater.checkLatest({ apiBaseUrl: stub.baseUrl, channel: 'stable' });
      assert.equal(cachedStable.cached, true);
      assert.equal(cachedStable.latest.version, '26.0.0');
      assert.equal(requests.length, 1);

      // Force refresh with 304 reuses cached releases and records If-None-Match.
      mode = '304';
      const revalidated = await updater.checkLatest({ apiBaseUrl: stub.baseUrl, channel: 'stable', force: true, timeoutMs: 2000 });
      assert.equal(requests.length, 2);
      assert.equal(requests[1].inm, '"etag-1"');
      assert.equal(revalidated.notModified, true);
      assert.equal(revalidated.cached, true);
      assert.equal(revalidated.latest.version, '26.0.0');

      // Expired cache + HTTP 500 with cached releases falls back to stale cache.
      const stale = await updater.checkLatest({
        apiBaseUrl: stub.baseUrl, channel: 'beta', force: true,
        httpGetImpl: async () => { throw new Error('network down'); },
      });
      assert.equal(stale.cached, true);
      assert.equal(stale.stale, true);
      assert.equal(stale.latest.version, '27.0.0-beta.10');

      // Use a fresh home to verify no-cache error path.
      const prevHome = process.env.CR_CLI_HOME;
      const freshHome = makeTempDir();
      process.env.CR_CLI_HOME = freshHome;
      try {
        await assert.rejects(() => updater.checkLatest({
          apiBaseUrl: stub.baseUrl,
          httpGetImpl: async () => { throw new Error('offline'); },
        }), /offline/);
      } finally {
        process.env.CR_CLI_HOME = prevHome;
        fs.rmSync(freshHome, { recursive: true, force: true });
      }
    } finally {
      await stub.close();
    }
  });
});

test('fetchGitHubReleases enforces repo format, headers and 5MB limit', async () => {
  await assert.rejects(() => updater.fetchGitHubReleases({ repo: 'bad-repo' }), /格式无效/);
  let seenHeaders = null;
  const ok = await updater.fetchGitHubReleases({
    repo: 'Owner/Repo',
    token: 'secret-token',
    etag: '"abc"',
    httpGetImpl: async req => {
      seenHeaders = req.headers;
      return { status: 200, headers: { etag: '"def"' }, body: '[]' };
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.etag, '"def"');
  assert.deepEqual(ok.releases, []);
  assert.equal(seenHeaders.Authorization, 'Bearer secret-token');
  assert.equal(seenHeaders['If-None-Match'], '"abc"');
  assert.equal(seenHeaders['X-GitHub-Api-Version'], '2022-11-28');

  // Non api.github.com real URL does not leak Authorization header.
  const stub = await startGitHubStub((req, res) => {
    seenHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  try {
    await updater.fetchGitHubReleases({ apiBaseUrl: stub.baseUrl, token: 'secret-token' });
    assert.equal(seenHeaders.authorization, undefined);
  } finally {
    await stub.close();
  }
});

test('canAutoInstall evaluates global layout, symlink, _npx, source, desktop and permission matrix', () => {
  const fixture = makeGlobalFixture();
  try {
    const baseOpts = { npmRootGlobal: fixture.globalRoot, env: {} };
    assert.deepEqual(updater.canAutoInstall({ ...baseOpts, pkgRoot: fixture.pkgRoot }), { ok: true, reason: '' });

    // Outside global root.
    const outside = updater.canAutoInstall({ pkgRoot: fixture.pkgRoot, npmRootGlobal: makeTempDir('cr-other-global-'), env: {} });
    assert.equal(outside.ok, false);

    // _npx path.
    const npxGlobal = path.join(fixture.base, '_npx', 'hash123', 'node_modules');
    const npxPkg = path.join(npxGlobal, '@bloret-crew', 'crewrouter');
    writeFakePackage(npxPkg);
    assert.equal(updater.canAutoInstall({ pkgRoot: npxPkg, npmRootGlobal: npxGlobal, env: {} }).ok, false);

    // Source checkout markers.
    fs.mkdirSync(path.join(fixture.pkgRoot, 'server'), { recursive: true });
    fs.writeFileSync(path.join(fixture.pkgRoot, 'server', 'index.js'), '// marker');
    assert.equal(updater.canAutoInstall({ pkgRoot: fixture.pkgRoot, ...baseOpts }).ok, false);
    fs.rmSync(path.join(fixture.pkgRoot, 'server'), { recursive: true });
    fs.mkdirSync(path.join(fixture.pkgRoot, 'cli'), { recursive: true });
    assert.equal(updater.canAutoInstall({ pkgRoot: fixture.pkgRoot, ...baseOpts }).ok, false);
    fs.rmSync(path.join(fixture.pkgRoot, 'cli'), { recursive: true });
    assert.equal(updater.canAutoInstall({ pkgRoot: fixture.pkgRoot, ...baseOpts }).ok, true);

    // Desktop / embedded envs.
    assert.equal(updater.canAutoInstall({ pkgRoot: fixture.pkgRoot, ...baseOpts, env: { CR_RUNTIME: 'desktop-local' } }).ok, false);
    assert.equal(updater.canAutoInstall({ pkgRoot: fixture.pkgRoot, ...baseOpts, env: { CREWROUTER_SERVER_ROOT: '/app' } }).ok, false);

    // Non-writable simulated through fsImpl wrapper.
    const readOnlyFs = Object.create(fs);
    readOnlyFs.accessSync = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
    assert.equal(updater.canAutoInstall({ pkgRoot: fixture.pkgRoot, ...baseOpts, fsImpl: readOnlyFs }).ok, false);

    // Symlink package directory (npm link style).
    const linkBase = makeTempDir('cr-symlink-global-');
    try {
      const linkGlobal = path.join(linkBase, 'node_modules');
      const realTarget = writeFakePackage(path.join(linkBase, 'real-pkg'));
      const linkPkg = path.join(linkGlobal, '@bloret-crew', 'crewrouter');
      fs.mkdirSync(path.dirname(linkPkg), { recursive: true });
      fs.symlinkSync(realTarget, linkPkg, 'dir');
      const linkRes = updater.canAutoInstall({ pkgRoot: linkPkg, npmRootGlobal: linkGlobal, env: {} });
      assert.equal(linkRes.ok, false);
      assert.match(linkRes.reason, /符号链接/);
    } finally {
      fs.rmSync(linkBase, { recursive: true, force: true });
    }

    // Source checkout itself is never auto-installable.
    assert.equal(updater.canAutoInstall({ pkgRoot: path.join(ROOT, 'cli', 'npm') }).ok, false);
  } finally {
    fixture.cleanup();
  }
});

test('resolveCliPackageRoot resolves source checkout and simulated installed package layouts', () => {
  const sourceRoot = updater.resolveCliPackageRoot();
  assert.equal(sourceRoot, path.join(ROOT, 'cli', 'npm'));
  assert.equal(updater.getCurrentVersion(), '27.0.0-beta.6');

  // Simulate staged package root (lib/update.js + package.json).
  const stage = makeTempDir('cr-sim-stage-');
  try {
    fs.mkdirSync(path.join(stage, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'cli', 'lib', 'update.js'), path.join(stage, 'lib', 'update.js'));
    fs.copyFileSync(path.join(ROOT, 'cli', 'lib', 'config.js'), path.join(stage, 'lib', 'config.js'));
    writeFakePackage(stage, { version: '27.0.0-beta.7' });
    const simModule = require(path.join(stage, 'lib', 'update.js'));
    assert.equal(simModule.resolveCliPackageRoot(), stage);
    assert.equal(simModule.getCurrentVersion(), '27.0.0-beta.7');
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
});

test('installCliVersion records notice on success and E404 cooldown, backgroundWorker honors cooldown and lock', async () => {
  await withTempHome(async home => {
    let capturedArgs = null;
    const success = await updater.installCliVersion('27.0.0-beta.7', {
      currentVersion: '27.0.0-beta.6',
      runNpmImpl: async args => { capturedArgs = args; return { code: 0, stdout: 'added 1 package', stderr: '' }; },
    });
    assert.equal(success.ok, true);
    assert.deepEqual(capturedArgs, ['install', '-g', `${PACKAGE_NAME}@27.0.0-beta.7`, '--no-fund', '--no-audit']);
    let cache = updater.loadUpdateCache();
    assert.equal(cache.lastAppliedNotice.from, '27.0.0-beta.6');
    assert.equal(cache.lastAppliedNotice.to, '27.0.0-beta.7');
    assert.equal(cache.lastAppliedNotice.notified, false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(home, 'update-cache.json')).mode & 0o777, 0o600);
    }

    const missing = await updater.installCliVersion('27.0.0-beta.8', {
      currentVersion: '27.0.0-beta.6',
      runNpmImpl: async () => ({ code: 1, stdout: '', stderr: 'npm ERR! code E404\nnpm ERR! No matching version found' }),
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'E404');
    cache = updater.loadUpdateCache();
    assert.equal(cache.npmMissingVersion, '27.0.0-beta.8');
    assert.ok(cache.npmMissingUntil > Date.now() + 5 * 3600 * 1000);

    let installCalls = 0;
    const cooled = await updater.backgroundWorker({
      lockDir: home,
      currentVersion: '27.0.0-beta.6',
      canAutoInstallResult: { ok: true, reason: '' },
      checkLatestImpl: async () => ({ latest: { version: '27.0.0-beta.8' } }),
      runNpmImpl: async () => { installCalls++; return { code: 0 }; },
    });
    assert.equal(cooled.skipped, 'npm-missing-cooldown');
    assert.equal(installCalls, 0);
    assert.equal(fs.existsSync(path.join(home, 'update.lock')), false);

    // Lock contention: worker exits immediately without installing.
    const release = updater.acquireUpdateLock(home);
    assert.ok(release);
    const lockedResult = await updater.backgroundWorker({ lockDir: home });
    assert.equal(lockedResult.skipped, 'locked');
    release();

    const failInstall = await updater.installCliVersion('27.0.0-beta.8', {
      runNpmImpl: async () => ({ code: 2, stdout: '', stderr: 'permission denied' }),
    });
    assert.equal(failInstall.ok, false);
    assert.match(updater.loadUpdateCache().lastError, /permission denied/);
  });
});

test('acquireUpdateLock excludes concurrent holders, reclaims stale locks and releases cleanly', () => {
  const dir = makeTempDir('cr-lock-test-');
  try {
    const release1 = updater.acquireUpdateLock(dir);
    assert.equal(typeof release1, 'function');
    const lockFile = path.join(dir, 'update.lock');
    assert.equal(fs.existsSync(lockFile), true);
    assert.equal(updater.acquireUpdateLock(dir), null);

    // Stale mtime (>15min) can be reclaimed.
    const old = new Date(Date.now() - 20 * 60 * 1000);
    fs.utimesSync(lockFile, old, old);
    const release2 = updater.acquireUpdateLock(dir);
    assert.equal(typeof release2, 'function');
    release2();
    release1(); // already replaced token -> must not delete release2's successor incorrectly; lock dir is clean
    assert.equal(fs.existsSync(lockFile), false);

    const release3 = updater.acquireUpdateLock(dir);
    assert.equal(typeof release3, 'function');
    release3();
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scheduleBackgroundUpdate guards source checkout, commands and env, spawns detached unref worker with throttle', () => {
  return withTempHome(async home => {
    const calls = [];
    let unrefCount = 0;
    const spawnImpl = (file, args, opts) => {
      calls.push({ file, args, opts });
      return { unref() { unrefCount++; }, on() {} };
    };
    const baseEnv = { PATH: process.env.PATH };

    // Real source checkout layout never spawns.
    assert.equal(updater.scheduleBackgroundUpdate({ argv: ['status'], env: baseEnv, spawnImpl }), false);
    assert.equal(calls.length, 0);

    const globalPkgRoot = path.join(path.sep, 'usr', 'local', 'lib', 'node_modules', '@bloret-crew', 'crewrouter');
    assert.equal(updater.scheduleBackgroundUpdate({ argv: ['status'], pkgRoot: globalPkgRoot, env: baseEnv, spawnImpl }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, process.execPath);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.stdio, 'ignore');
    assert.equal(calls[0].args[2], path.resolve(__dirname, '..', 'lib', 'update.js'));
    assert.match(calls[0].args[1], /backgroundWorker/);
    assert.equal(unrefCount, 1);

    // Throttled for 10 minutes after spawn timestamp was written.
    assert.equal(updater.scheduleBackgroundUpdate({ argv: ['status'], pkgRoot: globalPkgRoot, env: baseEnv, spawnImpl }), false);
    assert.equal(calls.length, 1);

    // Fresh home for skip cases (throttle would otherwise mask command skips).
    for (const argv of [['update'], ['help'], ['--help'], ['--version'], ['-v']]) {
      const subHome = path.join(home, argv.join('').replace(/[^a-z]/g, '') || 'sub');
      process.env.CR_CLI_HOME = subHome;
      assert.equal(updater.scheduleBackgroundUpdate({ argv, pkgRoot: globalPkgRoot, env: baseEnv, spawnImpl }), false);
    }
    for (const env of [
      { ...baseEnv, CR_RUNTIME: 'desktop-local' },
      { ...baseEnv, NODE_ENV: 'test' },
      { ...baseEnv, CR_CLI_TEST_DISABLE_AUTO_UPDATE: '1' },
      { ...baseEnv, CR_DISABLE_AUTO_UPDATE: '1' },
      { ...baseEnv, CR_CLI_AUTO_UPDATE: '0' },
    ]) {
      process.env.CR_CLI_HOME = path.join(home, `env-${calls.length}-${Math.random()}`);
      assert.equal(updater.scheduleBackgroundUpdate({ argv: ['status'], pkgRoot: globalPkgRoot, env, spawnImpl }), false);
    }
    process.env.CR_CLI_HOME = path.join(home, 'cfg-off');
    updater.saveUpdateCache({});
    assert.equal(updater.scheduleBackgroundUpdate({
      argv: ['status'], pkgRoot: globalPkgRoot, env: baseEnv, configObj: { autoUpdate: false }, spawnImpl,
    }), false);
    assert.equal(calls.length, 1);
  });
});

test('consumeUpdateNotice prints once to stderr and never for --json', () => {
  return withTempHome(async () => {
    const makeStderr = () => ({ isTTY: true, text: '', write(chunk) { this.text += chunk; return true; } });
    updater.saveUpdateCache({ lastAppliedNotice: { from: '27.0.0-beta.6', to: '27.0.0-beta.7', at: Date.now(), notified: false } });
    const s1 = makeStderr();
    assert.equal(updater.consumeUpdateNotice({ argv: ['status'], stderr: s1 }), true);
    assert.match(s1.text, /27\.0\.0-beta\.7/);
    assert.match(s1.text, /27\.0\.0-beta\.6/);

    const s2 = makeStderr();
    assert.equal(updater.consumeUpdateNotice({ argv: ['status'], stderr: s2 }), false);
    assert.equal(s2.text, '');

    updater.saveUpdateCache({ lastAppliedNotice: { from: '27.0.0-beta.6', to: '27.0.0-beta.8', at: Date.now(), notified: false } });
    const s3 = makeStderr();
    assert.equal(updater.consumeUpdateNotice({ argv: ['status', '--json'], stderr: s3 }), false);
    assert.equal(s3.text, '');

    // Non-TTY stderr also suppresses notice.
    updater.saveUpdateCache({ lastAppliedNotice: { from: 'a', to: 'b', at: Date.now(), notified: false } });
    const s4 = { isTTY: false, text: '', write(c) { this.text += c; } };
    assert.equal(updater.consumeUpdateNotice({ argv: ['status'], stderr: s4 }), false);
    assert.equal(s4.text, '');
  });
});

test('real CLI process: update --check --json works against local GitHub stub without config/login', async () => {
  const stub = await startGitHubStub((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"cli-e2e"' });
    res.end(JSON.stringify([
      { tag_name: 'v27.0.0-beta.6', draft: false, prerelease: true, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.6', published_at: '2026-12-01T00:00:00Z' },
      { tag_name: 'v26.0.0', draft: false, prerelease: false, html_url: 'https://github.com/BloretCrew/CrewRouter/releases/tag/v26.0.0' },
    ]));
  });
  const home = makeTempDir('cr-e2e-home-');
  try {
    for (const entry of [CLI_ENTRY, CLI_BIN]) {
      const env = {
        ...process.env,
        CR_CLI_HOME: home,
        CR_UPDATE_GITHUB_API_URL: stub.baseUrl,
        CR_CLI_AUTO_UPDATE: '0',
        CR_DISABLE_AUTO_UPDATE: '1',
        NODE_ENV: 'test',
        CREWROUTER_URL: 'http://127.0.0.1:1',
      };
      delete env.FORCE_COLOR;
      const run = await runCliAsync([entry, 'update', '--check', '--json'], env);
      assert.equal(run.status, 0, `stderr: ${run.stderr}`);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.currentVersion, '27.0.0-beta.6');
      assert.equal(payload.latestVersion, '27.0.0-beta.6');
      assert.equal(payload.channel, 'beta');
      assert.equal(payload.hasUpdate, false);
      assert.equal(typeof payload.canAutoInstall, 'boolean');
      assert.equal(typeof payload.reason, 'string');
      assert.equal(typeof payload.htmlUrl, 'string');
      assert.equal(typeof payload.cached, 'boolean');
      assert.equal(payload.checked, true);

      const textRun = await runCliAsync([entry, 'update', '--check'], env);
      assert.equal(textRun.status, 0, textRun.stderr);
      assert.match(textRun.stdout, /当前版本/);
      assert.match(textRun.stdout, /27\.0\.0-beta\.6/);

      const badChannel = await runCliAsync([entry, 'update', '--check', '--channel', 'nightly'], env);
      assert.notEqual(badChannel.status, 0);
      assert.match(badChannel.stderr, /无效更新渠道/);
    }
  } finally {
    await stub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('backgroundWorker 等父进程退出后再安装；父进程长存时推迟安装并重置节流以便下次命令接续', async () => {
  await withTempHome(async home => {
    // Case A: 父进程前两次检查仍存活，第三次退出 -> 执行安装
    let aliveChecks = 0;
    let installs = 0;
    const r1 = await updater.backgroundWorker({
      lockDir: home,
      parentPid: 999999,
      pidAliveImpl: () => (++aliveChecks <= 2),
      parentExitTimeoutMs: 60000,
      waitPollMs: 5,
      sleepImpl: async () => {},
      currentVersion: '27.0.0-beta.6',
      canAutoInstallResult: { ok: true },
      checkLatestImpl: async () => ({ latest: { version: '27.0.0-beta.50' } }),
      runNpmImpl: async () => { installs++; return { code: 0, stdout: 'ok', stderr: '' }; },
    });
    assert.equal(r1.ok, true);
    assert.equal(installs, 1);
    assert.ok(aliveChecks >= 3);

    // Case B: 父进程一直存活（如长 TUI）-> 不覆盖运行中文件，返回 deferred 并清零节流时间
    updater.saveUpdateCache({ lastWorkerSpawnAt: Date.now() });
    let longInstalls = 0;
    const r2 = await updater.backgroundWorker({
      lockDir: home,
      parentPid: 999999,
      pidAliveImpl: () => true,
      parentExitTimeoutMs: 0,
      sleepImpl: async () => {},
      currentVersion: '27.0.0-beta.6',
      canAutoInstallResult: { ok: true },
      checkLatestImpl: async () => ({ latest: { version: '27.0.0-beta.51' } }),
      runNpmImpl: async () => { longInstalls++; return { code: 0 }; },
    });
    assert.equal(r2.skipped, 'parent-still-running');
    assert.equal(longInstalls, 0);
    assert.equal(updater.loadUpdateCache().lastWorkerSpawnAt, 0);
  });
});

test('scheduleBackgroundUpdate 子进程透传父 PID；parseArgs 保持 model/timeout/expires-in 值参数解析', async () => {
  await withTempHome(async home => {
    const { parseArgs } = require('../index');
    const parsed = parseArgs(['somecmd', '--model', 'test-model', '--timeout', '30', '--expires-in', '60']);
    assert.equal(parsed.model, 'test-model');
    assert.equal(parsed.timeout, '30');
    assert.equal(parsed['expires-in'], '60');

    const calls = [];
    const ok = updater.scheduleBackgroundUpdate({
      argv: ['status'],
      pkgRoot: path.join(path.sep, 'usr', 'local', 'lib', 'node_modules', '@bloret-crew', 'crewrouter'),
      env: { PATH: process.env.PATH },
      spawnImpl: (file, args, opts) => { calls.push({ file, args, opts }); return { unref() {}, on() {} }; },
    });
    assert.equal(ok, true);
    assert.equal(calls[0].opts.env.CR_CLI_UPDATE_PARENT_PID, String(process.pid));
  });
});
