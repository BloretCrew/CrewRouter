'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const config = require('./config');

const CLI_PACKAGE_NAME = '@bloret-crew/crewrouter';
const DEFAULT_REPO = 'BloretCrew/CrewRouter';
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const NPM_MISSING_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const LOCK_STALE_MS = 15 * 60 * 1000;
const WORKER_THROTTLE_MS = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

let cachedNpmGlobalRoot = null;

function parseSemver(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some(part => part === '')) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function comparePrerelease(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) return Number(left) < Number(right) ? -1 : 1;
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

// Both valid semver use full precedence (prerelease < release); invalid versions sort below valid ones, then lexically.
function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left && !right) {
    const as = String(a);
    const bs = String(b);
    return as === bs ? 0 : (as < bs ? -1 : 1);
  }
  if (!left) return -1;
  if (!right) return 1;
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

function selectLatestRelease(releases, channel = 'beta') {
  if (!Array.isArray(releases)) return null;
  const ch = channel === 'stable' ? 'stable' : 'beta';
  const candidates = [];
  for (const item of releases) {
    if (!item || typeof item !== 'object' || item.draft === true) continue;
    if (ch === 'stable' && item.prerelease === true) continue;
    const tagName = String(item.tag_name || item.tagName || '').trim();
    const version = tagName.replace(/^v/i, '');
    if (!parseSemver(version)) continue;
    candidates.push({
      version,
      tagName,
      name: item.name || tagName,
      prerelease: Boolean(item.prerelease),
      htmlUrl: item.html_url || item.htmlUrl || '',
      publishedAt: item.published_at || item.publishedAt || null,
    });
  }
  candidates.sort((a, b) => compareSemver(b.version, a.version));
  return candidates[0] || null;
}

function isAutoUpdateEnabled(configObj = {}, env = process.env) {
  const cfg = configObj && typeof configObj === 'object' ? configObj : {};
  const environment = env || {};
  if (cfg.autoUpdate === false) return false;
  if (environment.CR_DISABLE_AUTO_UPDATE === '1' || environment.CR_DISABLE_AUTO_UPDATE === 'true') return false;
  if (environment.CR_CLI_AUTO_UPDATE === '0' || environment.CR_CLI_AUTO_UPDATE === 'false') return false;
  return true;
}

function loadRawConfig() {
  return config.readJson(config.configPath(), {});
}

function resolveChannel(channel, configObj, env = process.env) {
  const candidate = channel || (configObj && configObj.updateChannel) || (env && env.CR_UPDATE_CHANNEL) || 'beta';
  return candidate === 'stable' ? 'stable' : 'beta';
}

function isValidRepo(repo) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ''));
}

function slimRelease(item) {
  return {
    tag_name: String(item.tag_name || item.tagName || ''),
    name: item.name || null,
    prerelease: Boolean(item.prerelease),
    draft: Boolean(item.draft),
    html_url: item.html_url || item.htmlUrl || '',
    published_at: item.published_at || item.publishedAt || null,
  };
}

function defaultHttpGet({ url, headers, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (error) { reject(error); return; }
    const client = parsed.protocol === 'https:' ? https : http;
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      reject(new Error(`不支持的协议：${parsed.protocol}`));
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const req = client.request(parsed, { method: 'GET', headers }, res => {
      const status = res.statusCode || 0;
      const etag = res.headers.etag ? String(res.headers.etag) : null;
      if (status === 304) {
        res.resume();
        finish(resolve, { status: 304, etag, body: '' });
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('GitHub Releases 响应超过 5MB 限制'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        finish(resolve, { status, etag, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', error => finish(reject, error));
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`GitHub Releases 请求超时（${timeoutMs}ms）`));
    }, timeoutMs);
    req.on('error', error => finish(reject, error));
    req.end();
  });
}

async function fetchGitHubReleases(options = {}) {
  const env = options.env || process.env;
  const repo = options.repo || env.CR_UPDATE_GITHUB_REPO || DEFAULT_REPO;
  if (!isValidRepo(repo)) {
    throw Object.assign(new Error(`GitHub 仓库名格式无效：${repo}`), { code: 'INVALID_REPO' });
  }
  const apiBaseUrl = String(options.apiBaseUrl || env.CR_UPDATE_GITHUB_API_URL || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
  const target = new URL(`${apiBaseUrl}/repos/${repo}/releases?per_page=30`);
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'crewrouter-cli-updater',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (options.etag) headers['If-None-Match'] = String(options.etag);
  const token = options.token || env.CR_UPDATE_GITHUB_TOKEN || env.GITHUB_TOKEN;
  if (token && (target.hostname.toLowerCase() === 'api.github.com' || options.httpGetImpl)) {
    headers.Authorization = `Bearer ${token}`;
  }

  let raw;
  if (typeof options.httpGetImpl === 'function') {
    raw = await options.httpGetImpl({ url: target.toString(), method: 'GET', headers, timeoutMs });
  } else {
    raw = await defaultHttpGet({ url: target.toString(), headers, timeoutMs });
  }
  const status = Number(raw.status || raw.statusCode || 0);
  const rawHeaders = raw.headers || {};
  const etag = raw.etag || (rawHeaders.etag ? String(rawHeaders.etag) : null) || options.etag || null;
  if (status === 304) return { status: 304, etag, releases: null };
  if (status !== 200) {
    let detail = '';
    const rawBody = raw.body !== undefined ? raw.body : raw.data;
    if (typeof rawBody === 'string' && rawBody) {
      try { const parsed = JSON.parse(rawBody); detail = parsed && parsed.message ? String(parsed.message) : ''; } catch (_) {}
      if (!detail) detail = rawBody.slice(0, 200).replace(/\s+/g, ' ').trim();
    }
    const err = new Error(`GitHub Releases 请求失败（HTTP ${status}）${detail ? `：${detail.slice(0, 300)}` : ''}`);
    err.statusCode = status;
    throw err;
  }
  let data = raw.body !== undefined ? raw.body : (raw.data !== undefined ? raw.data : raw.releases);
  if (Buffer.isBuffer(data)) data = data.toString('utf8');
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (_) {
      throw new Error('GitHub Releases 响应不是有效 JSON');
    }
  }
  if (!Array.isArray(data)) throw new Error('GitHub Releases 响应不是数组');
  return { status: 200, etag, releases: data };
}

function updateCachePath() {
  return path.join(config.cliHome(), 'update-cache.json');
}

function loadUpdateCache() {
  return config.readJson(updateCachePath(), {});
}

function saveUpdateCache(patch) {
  const current = loadUpdateCache();
  const nextPatch = typeof patch === 'function' ? patch(current) : (patch || {});
  return config.atomicWriteJson(updateCachePath(), { ...current, ...nextPatch }, 0o600) || loadUpdateCache();
}

async function checkLatest(options = {}) {
  const env = options.env || process.env;
  const configObj = options.configObj || loadRawConfig();
  const channel = resolveChannel(options.channel, configObj, env);
  const now = typeof options.now === 'function' ? options.now() : (options.now || Date.now());
  const cache = loadUpdateCache();
  const hasCachedReleases = Array.isArray(cache.releases) && typeof cache.checkedAt === 'number';
  const fresh = hasCachedReleases && (now - cache.checkedAt) < CACHE_TTL_MS;

  if (!options.force && fresh) {
    return {
      latest: selectLatestRelease(cache.releases, channel),
      channel,
      cached: true,
      checked: false,
      checkedAt: cache.checkedAt,
      etag: cache.etag || null,
    };
  }

  try {
    const result = await fetchGitHubReleases({
      repo: options.repo,
      token: options.token,
      etag: cache.etag || undefined,
      timeoutMs: options.timeoutMs || 5000,
      apiBaseUrl: options.apiBaseUrl,
      httpGetImpl: options.httpGetImpl,
      env,
    });
    if (result.status === 304) {
      const releases = Array.isArray(cache.releases) ? cache.releases : [];
      saveUpdateCache({ etag: result.etag || cache.etag || null, checkedAt: now });
      return {
        latest: selectLatestRelease(releases, channel),
        channel,
        cached: true,
        checked: true,
        notModified: true,
        checkedAt: now,
        etag: result.etag || cache.etag || null,
      };
    }
    const slim = result.releases.slice(0, 60).map(slimRelease);
    saveUpdateCache({ etag: result.etag || null, checkedAt: now, releases: slim });
    return {
      latest: selectLatestRelease(slim, channel),
      channel,
      cached: false,
      checked: true,
      notModified: false,
      checkedAt: now,
      etag: result.etag || null,
    };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    if (Array.isArray(cache.releases)) {
      return {
        latest: selectLatestRelease(cache.releases, channel),
        channel,
        cached: true,
        checked: false,
        stale: true,
        error: message,
        checkedAt: cache.checkedAt || null,
        etag: cache.etag || null,
      };
    }
    throw error;
  }
}

function findRepoCheckoutRoot(startDir = __dirname, fsImpl = fs) {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 12; i++) {
    if (fsImpl.existsSync(path.join(dir, 'server', 'index.js')) && fsImpl.existsSync(path.join(dir, 'cli')) && fsImpl.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveCliPackageRoot(startDir = __dirname) {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 12; i++) {
    const manifest = path.join(dir, 'package.json');
    try {
      if (fs.existsSync(manifest)) {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (pkg && pkg.name === CLI_PACKAGE_NAME) return dir;
      }
    } catch (_) { /* keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Source checkout: cli/npm/package.json holds the published package version.
  const fallbackNpmDir = path.resolve(startDir, '..', 'npm');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(fallbackNpmDir, 'package.json'), 'utf8'));
    if (pkg && pkg.name === CLI_PACKAGE_NAME) return fallbackNpmDir;
  } catch (_) { /* fall through */ }
  return path.resolve(startDir, '..');
}

function getCurrentVersion(pkgRoot) {
  const root = pkgRoot || resolveCliPackageRoot();
  for (const file of [path.join(root, 'package.json'), path.resolve(__dirname, '..', 'npm', 'package.json'), path.resolve(__dirname, '..', '..', 'package.json')]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (pkg && pkg.version) return String(pkg.version);
    } catch (_) { /* try next */ }
  }
  try { return String(require('./version').version); } catch (_) { return '0.0.0'; }
}

function resolveNpmGlobalRoot({ npmRootGlobal, env = process.env, spawnSyncImpl } = {}) {
  if (npmRootGlobal) return path.resolve(npmRootGlobal);
  if (cachedNpmGlobalRoot) return cachedNpmGlobalRoot;
  const run = spawnSyncImpl || spawnSync;
  const npmBin = (env && env.npm_config_platform === 'win32') || process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const result = run(npmBin, ['root', '-g'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (result && result.status === 0 && result.stdout) {
      const root = String(result.stdout).trim();
      if (root) {
        cachedNpmGlobalRoot = path.resolve(root);
        return cachedNpmGlobalRoot;
      }
    }
  } catch (_) { /* handled below */ }
  return null;
}

function isPathInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function canAutoInstall(options = {}) {
  const env = options.env || process.env;
  const fsImpl = options.fsImpl || fs;
  if (env.CR_RUNTIME === 'desktop-local') return { ok: false, reason: 'Desktop 内嵌运行时不自动更新 CLI' };
  if (env.CREWROUTER_SERVER_ROOT) return { ok: false, reason: '内嵌服务环境（CREWROUTER_SERVER_ROOT）下不自动更新 CLI' };

  const pkgRoot = path.resolve(options.pkgRoot || resolveCliPackageRoot());
  const manifestPath = path.join(pkgRoot, 'package.json');
  let pkg;
  try { pkg = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8')); }
  catch (_) { return { ok: false, reason: '未找到有效的 CLI package.json' }; }
  if (!pkg || pkg.name !== CLI_PACKAGE_NAME) return { ok: false, reason: '当前包不是已安装的 CLI npm 包' };

  if (pkgRoot.split(path.sep).includes('_npx')) return { ok: false, reason: 'npx 缓存目录（_npx）不执行自动更新' };
  const repoRoot = findRepoCheckoutRoot(__dirname, fsImpl);
  if (fsImpl.existsSync(path.join(pkgRoot, 'server', 'index.js')) || fsImpl.existsSync(path.join(pkgRoot, 'cli'))) {
    return { ok: false, reason: '源码 checkout 目录不执行自动更新' };
  }
  if (repoRoot && isPathInside(pkgRoot, repoRoot)) {
    return { ok: false, reason: '源码 checkout 目录不执行自动更新' };
  }

  const globalRoot = resolveNpmGlobalRoot({ npmRootGlobal: options.npmRootGlobal, env, spawnSyncImpl: options.spawnSyncImpl });
  if (!globalRoot) return { ok: false, reason: '无法解析全局 npm 根目录（npm root -g）' };
  try {
    if (fsImpl.lstatSync(pkgRoot).isSymbolicLink()) return { ok: false, reason: '包目录是符号链接（如 npm link），跳过自动更新' };
    const realPkg = fsImpl.realpathSync(pkgRoot);
    const realGlobal = fsImpl.realpathSync(globalRoot);
    if (!isPathInside(realPkg, realGlobal)) return { ok: false, reason: '包目录不在全局 npm 安装目录下' };
    const realParent = fsImpl.realpathSync(path.dirname(pkgRoot));
    if (realPkg !== path.join(realParent, path.basename(pkgRoot))) {
      return { ok: false, reason: '包目录解析路径异常（疑似符号链接）' };
    }
  } catch (error) {
    return { ok: false, reason: `检查安装路径失败：${error && error.message ? error.message : error}` };
  }

  const wOk = (fsImpl.constants || fs.constants).W_OK;
  try {
    fsImpl.accessSync(pkgRoot, wOk);
    fsImpl.accessSync(manifestPath, wOk);
  } catch (_) {
    return { ok: false, reason: '安装目录或 package.json 不可写（需要手动升级权限）' };
  }
  return { ok: true, reason: '' };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'EPERM'; }
}

function acquireUpdateLock(lockDir = config.cliHome(), options = {}) {
  const fsImpl = options.fsImpl || fs;
  const lockFile = options.lockFile || path.join(lockDir, 'update.lock');
  const dir = path.dirname(lockFile);
  const now = typeof options.now === 'number' ? options.now : Date.now();
  try { fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (_) {}

  const tryCreate = () => {
    const token = `${process.pid}:${now}:${Math.random().toString(36).slice(2)}`;
    let fd = null;
    try {
      fd = fsImpl.openSync(lockFile, 'wx', 0o600);
      fsImpl.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: now, token })}\n`, 'utf8');
      fsImpl.closeSync(fd);
      fd = null;
    } catch (error) {
      if (fd !== null) { try { fsImpl.closeSync(fd); } catch (_) {} }
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        const current = JSON.parse(fsImpl.readFileSync(lockFile, 'utf8'));
        if (current && current.token === token) fsImpl.unlinkSync(lockFile);
      } catch (_) { /* lock already gone */ }
    };
  };

  try {
    return tryCreate();
  } catch (error) {
    if (!error || error.code !== 'EEXIST') return null;
  }

  let stale = false;
  try {
    const stat = fsImpl.statSync(lockFile);
    const at = now - Number(stat.mtimeMs || 0);
    stale = at > LOCK_STALE_MS;
    if (!stale) {
      const data = JSON.parse(fsImpl.readFileSync(lockFile, 'utf8'));
      if (data && data.pid && !pidAlive(Number(data.pid))) stale = true;
    }
  } catch (_) {
    stale = false;
  }
  if (!stale) return null;
  try { fsImpl.unlinkSync(lockFile); } catch (_) { return null; }
  try { return tryCreate(); } catch (_) { return null; }
}

function appendLog(line) {
  try {
    fs.mkdirSync(config.logDir(), { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(config.logDir(), 'cli-update.log'), `${line}\n`, { mode: 0o600 });
  } catch (_) { /* never fail update flow on logging */ }
}

function runNpmInstallDefault(args, { timeoutMs, logFile, platform = process.platform }) {
  return new Promise(resolve => {
    const cmd = platform === 'win32' ? 'npm.cmd' : 'npm';
    let outStream = null;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
      outStream = fs.createWriteStream(logFile, { flags: 'a', mode: 0o600 });
    } catch (_) { outStream = null; }

    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
    } catch (error) {
      if (outStream) outStream.end();
      resolve({ code: 1, stdout: '', stderr: String(error.message || error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const appendOut = chunk => {
      if (outStream) outStream.write(chunk);
      if (stdout.length < 262144) stdout += chunk.toString('utf8');
    };
    const appendErr = chunk => {
      if (outStream) outStream.write(chunk);
      if (stderr.length < 262144) stderr += chunk.toString('utf8');
    };
    if (child.stdout) child.stdout.on('data', appendOut);
    if (child.stderr) child.stderr.on('data', appendErr);
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (_) {}
    }, timeoutMs);
    child.on('error', error => {
      clearTimeout(timer);
      if (outStream) outStream.end();
      resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message || error}` });
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (outStream) outStream.end();
      resolve({ code: timedOut ? 124 : (code === null ? 1 : code), stdout, stderr: timedOut ? `${stderr}\nnpm install 超时` : stderr });
    });
  });
}

async function installCliVersion(version, options = {}) {
  const cleanVersion = String(version || '').replace(/^v/i, '');
  if (!parseSemver(cleanVersion)) return { ok: false, code: 'INVALID_VERSION', error: `无效的 CLI 版本号：${version}` };
  const currentVersion = options.currentVersion || getCurrentVersion(options.pkgRoot);
  const platform = options.platform || process.platform;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : INSTALL_TIMEOUT_MS;
  const logFile = options.logFile || path.join(config.logDir(), 'cli-update.log');
  const args = ['install', '-g', `${CLI_PACKAGE_NAME}@${cleanVersion}`, '--no-fund', '--no-audit'];
  appendLog(`[${new Date().toISOString()}] install ${CLI_PACKAGE_NAME}@${cleanVersion} (current ${currentVersion})`);

  let result;
  try {
    if (typeof options.runNpmImpl === 'function') {
      result = await options.runNpmImpl(args, { timeoutMs, logFile, version: cleanVersion, currentVersion });
      const code = result.code !== undefined ? result.code : (result.status !== undefined ? result.status : 0);
      result = { code: Number(code) || 0, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
    } else {
      result = await runNpmInstallDefault(args, { timeoutMs, logFile, platform });
    }
  } catch (error) {
    result = { code: 1, stdout: '', stderr: String(error && error.message ? error.message : error) };
  }

  const combined = `${result.stdout}\n${result.stderr}`;
  if (result.code === 0) {
    saveUpdateCache({
      lastAppliedNotice: { from: currentVersion, to: cleanVersion, at: Date.now(), notified: false },
    });
    appendLog(`[${new Date().toISOString()}] install ${cleanVersion} succeeded`);
    return { ok: true, version: cleanVersion };
  }

  const summary = (combined.trim() || `npm install 退出码 ${result.code}`).slice(-2000);
  if (/E404|No matching version found/.test(combined)) {
    const now = Date.now();
    saveUpdateCache({
      npmMissingVersion: cleanVersion,
      npmMissingUntil: now + NPM_MISSING_COOLDOWN_MS,
      lastError: `npm 尚未发布版本 ${cleanVersion}（E404）`,
    });
    appendLog(`[${new Date().toISOString()}] npm missing ${cleanVersion} (E404), cooldown until ${now + NPM_MISSING_COOLDOWN_MS}`);
    return { ok: false, code: 'E404', error: summary };
  }

  saveUpdateCache({ lastError: summary });
  appendLog(`[${new Date().toISOString()}] install ${cleanVersion} failed: ${summary}`);
  return { ok: false, code: result.code === 124 ? 'TIMEOUT' : 'NPM_FAILED', error: summary };
}

async function backgroundWorker(options = {}) {
  const env = options.env || process.env;
  const release = acquireUpdateLock(options.lockDir || config.cliHome(), options.lockOptions || {});
  if (!release) return { ok: false, skipped: 'locked' };
  try {
    const configObj = options.configObj || loadRawConfig();
    if (!isAutoUpdateEnabled(configObj, env)) return { ok: false, skipped: 'auto-update-disabled' };
    const auto = options.canAutoInstallResult || canAutoInstall(options.canAutoInstallOptions || { env });
    if (!auto.ok) return { ok: false, skipped: 'cannot-auto-install', reason: auto.reason };

    const channel = resolveChannel(options.channel, configObj, env);
    const checkImpl = options.checkLatestImpl || checkLatest;
    const result = await checkImpl({ force: false, channel, env, configObj });
    const latest = result && result.latest;
    if (!latest || !latest.version) return { ok: false, reason: 'no-release' };

    const currentVersion = options.currentVersion || getCurrentVersion();
    if (compareSemver(currentVersion, latest.version) >= 0) return { ok: true, upToDate: true, currentVersion, latestVersion: latest.version };

    const cache = loadUpdateCache();
    const now = Date.now();
    if (Number(cache.npmMissingUntil) > now && cache.npmMissingVersion === latest.version) {
      appendLog(`[${new Date().toISOString()}] skip ${latest.version}: in npm missing cooldown`);
      return { ok: false, skipped: 'npm-missing-cooldown', version: latest.version };
    }

    // 避免在命令或 TUI 运行中途替换全局包文件：等父进程退出后再安装。
    // 若父进程长时间未退出（如交互式 TUI），保留本次检查结果并让下次命令触发安装。
    const rawParentPid = options.parentPid !== undefined ? Number(options.parentPid) : Number(env.CR_CLI_UPDATE_PARENT_PID || 0);
    const parentPid = Number.isInteger(rawParentPid) && rawParentPid > 0 && rawParentPid !== process.pid ? rawParentPid : 0;
    if (parentPid) {
      const checkAlive = options.pidAliveImpl || pidAlive;
      const parentTimeoutMs = Number(options.parentExitTimeoutMs ?? env.CR_CLI_UPDATE_PARENT_TIMEOUT_MS) >= 0
        ? Number(options.parentExitTimeoutMs ?? env.CR_CLI_UPDATE_PARENT_TIMEOUT_MS)
        : 30 * 1000;
      const pollMs = Number(options.waitPollMs) > 0 ? Number(options.waitPollMs) : 500;
      const deadline = Date.now() + parentTimeoutMs;
      const sleepImpl = options.sleepImpl || (ms => new Promise(resolve => setTimeout(resolve, ms)));
      while (checkAlive(parentPid) && Date.now() < deadline) {
        await sleepImpl(pollMs);
      }
      if (checkAlive(parentPid)) {
        saveUpdateCache({ lastWorkerSpawnAt: 0 });
        appendLog(`[${new Date().toISOString()}] defer install ${latest.version}: parent CLI process ${parentPid} still running`);
        return { ok: true, skipped: 'parent-still-running', latestVersion: latest.version };
      }
    }

    const installImpl = options.installImpl || installCliVersion;
    return await installImpl(latest.version, { currentVersion, runNpmImpl: options.runNpmImpl });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    try { saveUpdateCache({ lastError: message }); } catch (_) {}
    appendLog(`[${new Date().toISOString()}] background worker error: ${message}`);
    return { ok: false, error: message };
  } finally {
    try { release(); } catch (_) {}
  }
}

function isGlobalNpmPackageLayout(pkgRoot) {
  if (!pkgRoot || pkgRoot.split(path.sep).includes('_npx')) return false;
  return pkgRoot.includes(`${path.sep}node_modules${path.sep}@bloret-crew${path.sep}crewrouter`);
}

function scheduleBackgroundUpdate(options = {}) {
  try {
    const argv = Array.isArray(options.argv) ? options.argv : process.argv.slice(2);
    const env = options.env || process.env;
    const configObj = options.configObj || loadRawConfig();
    if (!isAutoUpdateEnabled(configObj, env)) return false;
    if (env.CR_RUNTIME === 'desktop-local') return false;
    if (env.NODE_ENV === 'test' || env.CR_CLI_TEST_DISABLE_AUTO_UPDATE === '1') return false;

    const { parseArgs } = require('../index');
    const args = parseArgs(argv);
    const command = args._[0] || (args.help ? 'help' : args.version ? 'version' : 'tui');
    if (['update', 'help', '--help', '--version', '-v'].includes(command)) return false;
    if (args.help || args.version || argv.includes('--help') || argv.includes('--version') || argv.includes('-v')) return false;

    // Fast sync guard: source checkouts and non-global layouts never spawn workers from dispatch.
    const pkgRoot = options.pkgRoot || resolveCliPackageRoot();
    if (!isGlobalNpmPackageLayout(pkgRoot)) return false;

    const now = Date.now();
    const cache = loadUpdateCache();
    if (Number(cache.lastWorkerSpawnAt) && now - Number(cache.lastWorkerSpawnAt) < WORKER_THROTTLE_MS) return false;
    saveUpdateCache({ lastWorkerSpawnAt: now });

    const sp = options.spawnImpl || spawn;
    const child = sp(process.execPath, ['-e', 'require(process.argv[1]).backgroundWorker().then(()=>process.exit(0),()=>process.exit(0));', __filename], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ...env, CR_CLI_UPDATE_PARENT_PID: String(process.pid) },
      windowsHide: true,
    });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

function consumeUpdateNotice(options = {}) {
  const argv = Array.isArray(options.argv) ? options.argv : process.argv.slice(2);
  const stderr = options.stderr || process.stderr;
  const cache = loadUpdateCache();
  const notice = cache.lastAppliedNotice;
  if (!notice || !notice.to || notice.notified) return false;
  if (!argv.includes('--json') && (stderr.isTTY || options.force === true)) {
    try { saveUpdateCache({ lastAppliedNotice: { ...notice, notified: true } }); } catch (_) {}
    stderr.write(`已自动更新到 CLI 版本 ${notice.to}（原 ${notice.from || '未知'}）。\n`);
    return true;
  }
  return false;
}

module.exports = {
  CLI_PACKAGE_NAME,
  CACHE_TTL_MS,
  LOCK_STALE_MS,
  WORKER_THROTTLE_MS,
  NPM_MISSING_COOLDOWN_MS,
  parseSemver,
  compareSemver,
  selectLatestRelease,
  isAutoUpdateEnabled,
  fetchGitHubReleases,
  loadUpdateCache,
  saveUpdateCache,
  checkLatest,
  canAutoInstall,
  acquireUpdateLock,
  installCliVersion,
  backgroundWorker,
  scheduleBackgroundUpdate,
  consumeUpdateNotice,
  resolveCliPackageRoot,
  getCurrentVersion,
};
