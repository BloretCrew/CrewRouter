/**
 * 自动更新模块（GitHub Releases 版本源）
 *
 * 检查 GitHub Releases、下载 tar.gz 更新包、校验 SHA256、安全解压并覆盖程序文件后重启。
 * 面向 self-hosted 直接运行（dist/ 布局）；Docker / 源码 / 环境变量禁用 / Desktop 内嵌时仅允许检查。
 * 管理后台可配置 autoInstall（默认关闭，仅检查提示）、更新渠道与检查间隔。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const axios = require('axios');
const Logger = require('../logger');
const config = require('../config-loader');
const { validateUrl } = require('./url-validator');
const { createPinnedHttpAgents } = require('./pinned-http-agents');
const { extractTarGzSafe } = require('./tar-safe');
const {
  GITHUB_API_ORIGIN,
  parseSemver,
  compareSemver,
  normalizeChannel,
  selectRelease,
  parseSha256Sums,
  getGitHubRepo,
  getGitHubToken,
  createGitHubReleaseClient,
} = require('./github-releases');

const execFileAsync = promisify(execFile);

const MAX_UPDATE_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_SUMS_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const INITIAL_CHECK_DELAY_MS = 2 * 60 * 1000;
const AUTO_MAX_FAIL_COUNT = 2;
const BACKUP_KEEP_COUNT = 3;

/** 绝对不能覆盖或删除的顶层条目 */
const PRESERVE_NAMES = new Set([
  'config.json',
  'node_modules',
  'data',
  'log',
  'logs',
  '.env',
  'updates',
  '.git',
]);

function isTruthyEnv(val) {
  return val === '1' || val === 'true';
}

function canWriteDir(dir) {
  try {
    if (!dir || !fs.existsSync(dir)) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    const probe = path.join(dir, `.update-write-probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch (_) {
    return false;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function rmrf(target) {
  if (!target || !fs.existsSync(target)) return;
  fs.rmSync(target, { recursive: true, force: true });
}

function copyRecursive(src, dest) {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) {
    throw new Error(`更新包内不允许包含符号链接: ${src}`);
  }
  if (stat.isDirectory()) {
    ensureDir(dest);
    for (const name of fs.readdirSync(src)) {
      copyRecursive(path.join(src, name), path.join(dest, name));
    }
  } else if (stat.isFile()) {
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o644);
  } else {
    throw new Error(`更新包内不允许包含特殊文件: ${src}`);
  }
}

function writeJsonAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJsonSafe(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (headers[name] !== undefined) return headers[name];
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

function isAllowedDownloadHost(hostname) {
  const h = String(hostname || '').replace(/\.$/, '').toLowerCase();
  if (!h) return false;
  if (h === 'api.github.com' || h === 'github.com' || h === 'codeload.github.com') return true;
  return h.endsWith('.githubusercontent.com');
}

function validateDownloadUrl(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    throw new Error(`无效的下载 URL: ${urlString}`);
  }
  if (u.protocol !== 'https:') throw new Error(`下载地址必须使用 HTTPS: ${urlString}`);
  if (u.username || u.password) throw new Error('下载 URL 不允许包含凭据');
  if (!isAllowedDownloadHost(u.hostname)) {
    throw new Error(`下载地址域名不在允许范围内: ${u.hostname}`);
  }
  return u;
}

async function defaultTransport(urlString, { headers, timeoutMs, maxBytes }) {
  const check = await validateUrl(urlString, { allowPrivate: false });
  if (!check.ok || check.url.protocol !== 'https:' || check.url.username || check.url.password) {
    throw new Error(`更新包 URL 安全校验失败: ${check.error || '必须使用无凭据的公网 HTTPS 地址'}`);
  }
  const agents = createPinnedHttpAgents(check);
  try {
    const resp = await axios.get(check.url.toString(), {
      responseType: 'stream',
      timeout: timeoutMs,
      maxRedirects: 0,
      maxContentLength: maxBytes,
      proxy: false,
      httpAgent: agents.httpAgent,
      httpsAgent: agents.httpsAgent,
      headers,
      validateStatus: () => true,
    });
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      agents.destroy();
    };
    resp.data.once('end', cleanup);
    resp.data.once('close', cleanup);
    resp.data.once('error', cleanup);
    return { status: resp.status, headers: resp.headers, stream: resp.data, cleanup };
  } catch (err) {
    agents.destroy();
    throw err;
  }
}

function findPayloadRoot(extractDir, maxDepth = 5) {
  const root = path.resolve(extractDir);
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length) {
    const { dir, depth } = queue.shift();
    if (depth > maxDepth) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch (_) {
      continue;
    }
    const resolved = path.resolve(dir);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) continue;
    if (entries.includes('server.js') && entries.includes('package.json')) {
      return resolved;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) queue.push({ dir: full, depth: depth + 1 });
      } catch (_) {
        /* ignore */
      }
    }
  }
  return null;
}

function isRunningFromSource() {
  const entry = process.argv[1] || '';
  if (/[/\\]server[/\\]index\.js$/.test(entry)) return true;
  if (/[/\\]server[/\\]utils$/.test(__dirname)) return true;
  return false;
}

function resolveAppRoot() {
  const candidates = [
    path.join(__dirname),
    path.join(__dirname, '..'),
    process.cwd(),
    path.join(process.cwd(), 'dist'),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'server.js')) && fs.existsSync(path.join(dir, 'package.json'))) {
        return dir;
      }
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

function readLocalVersion(appRoot) {
  const candidates = [
    appRoot && path.join(appRoot, 'package.json'),
    path.join(__dirname, 'package.json'),
    path.join(__dirname, '..', '..', 'package.json'),
    path.join(process.cwd(), 'package.json'),
    path.join(process.cwd(), 'dist', 'package.json'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (pkg.version) return { version: pkg.version, path: p };
      }
    } catch (err) {
      Logger.warn(`[update] 读取 package.json 失败: ${p} — ${err.message}`);
    }
  }
  return { version: process.env.npm_package_version || config.app?.version || '0.0.0', path: null };
}

async function runCmd(bin, args, opts = {}) {
  Logger.info(`[update] 执行: ${bin} ${args.join(' ')}`);
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      maxBuffer: 20 * 1024 * 1024,
      timeout: opts.timeout || 120000,
      cwd: opts.cwd,
      env: process.env,
    });
    if (stdout && stdout.trim()) Logger.info(`[update] ${bin} stdout: ${stdout.trim().slice(0, 500)}`);
    if (stderr && stderr.trim()) Logger.info(`[update] ${bin} stderr: ${stderr.trim().slice(0, 500)}`);
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`未找到命令 ${bin}，请确保该命令已安装`);
    const detail = (err.stderr || err.stdout || err.message || '').toString().slice(0, 800);
    throw new Error(`${bin} 失败: ${detail}`);
  }
}

/**
 * 创建独立 updater 实例；deps 支持注入传输层、文件根目录、npm/重启函数以便测试。
 */
function createUpdater(deps = {}) {
  const env = deps.env || process.env;
  const transport = deps.transport || defaultTransport;
  const releaseClient = deps.releaseClient || null;
  const initialDelayMs = deps.initialDelayMs ?? INITIAL_CHECK_DELAY_MS;
  const maxFailCount = deps.maxAutoFailCount ?? AUTO_MAX_FAIL_COUNT;
  const setTimeoutFn = deps.setTimeoutFn || setTimeout;
  const setIntervalFn = deps.setIntervalFn || setInterval;
  const clearTimeoutFn = deps.clearTimeoutFn || clearTimeout;
  const clearIntervalFn = deps.clearIntervalFn || clearInterval;

  let applyLock = false;
  let lastSelectedRelease = null;
  let startTimer = null;
  let updateTimer = null;
  let schedulerRunning = false;

  const state = {
    phase: 'idle',
    message: '',
    progress: 0,
    currentVersion: null,
    latestVersion: null,
    latestName: null,
    latestTag: null,
    hasUpdate: false,
    canApply: false,
    reason: null,
    error: null,
    lastCheckedAt: null,
    updatedAt: null,
    htmlUrl: null,
    body: null,
    prerelease: false,
    packageAvailable: false,
    assetName: null,
  };

  function setState(partial) {
    Object.assign(state, partial);
    state.updatedAt = new Date().toISOString();
    Logger.info(`[update] 状态: phase=${state.phase} progress=${state.progress}% message=${state.message || '-'}`);
  }

  function getClient() {
    if (releaseClient) return releaseClient;
    if (!deps._client) {
      deps._client = createGitHubReleaseClient({
        cacheFile: path.join(resolveStateDir(), 'github-release-cache.json'),
        apiBaseUrl: deps.apiBaseUrl || env.CR_UPDATE_GITHUB_API_URL || undefined,
        userAgent: `CrewRouter-Updater/${readLocalVersion(null).version}`,
      });
    }
    return deps._client;
  }

  function getRuntimeInfo() {
    const envDisabled = isTruthyEnv(env.CR_DISABLE_AUTO_UPDATE) || env.CR_RUNTIME === 'desktop-local';
    const docker = typeof deps.isDocker === 'boolean' ? deps.isDocker : fs.existsSync('/.dockerenv');
    const fromSource = typeof deps.fromSourceOverride === 'boolean' ? deps.fromSourceOverride : isRunningFromSource();
    const appRoot = (fromSource || envDisabled) ? null : (deps.appRootOverride || resolveAppRoot());
    const { version: currentVersion } = readLocalVersion(appRoot);
    const isDistLayout = !!(appRoot && fs.existsSync(path.join(appRoot, 'server.js')));

    let canApply = true;
    let reason = null;
    if (env.CR_RUNTIME === 'desktop-local') {
      canApply = false;
      reason = '当前由 Desktop 应用托管运行，桌面端版本更新由 Desktop 应用统一负责。';
    } else if (isTruthyEnv(env.CR_DISABLE_AUTO_UPDATE)) {
      canApply = false;
      reason = '已通过环境变量 CR_DISABLE_AUTO_UPDATE 禁用自动更新。';
    } else if (docker) {
      canApply = false;
      reason = '当前运行在 Docker 中，不支持容器内一键替换；请拉取新镜像后使用 docker compose up -d 更新。';
    } else if (fromSource) {
      canApply = false;
      reason = '当前为源码开发模式，自动更新仅支持构建后的 dist 直接运行部署。';
    } else if (!appRoot) {
      canApply = false;
      reason = '未检测到可更新的 dist 布局（需要与 server.js 同级的 package.json）。';
    } else if (!canWriteDir(appRoot)) {
      canApply = false;
      reason = `应用目录不可写: ${appRoot}`;
    }

    return { appRoot, currentVersion, canApply, reason, isDocker: docker, isDistLayout, fromSource };
  }

  function resolveStateDir() {
    if (deps.stateDir) return deps.stateDir;
    if (env.CR_UPDATE_STATE_DIR) return path.resolve(env.CR_UPDATE_STATE_DIR);
    const fromSource = typeof deps.fromSourceOverride === 'boolean' ? deps.fromSourceOverride : isRunningFromSource();
    const base = (!fromSource && deps.appRootOverride) ? deps.appRootOverride : (fromSource ? process.cwd() : (deps.appRootOverride || null));
    return path.join(base || process.cwd(), 'data', 'updates');
  }

  function getConfigPaths() {
    const dir = resolveStateDir();
    return {
      configFile: path.join(dir, 'update-config.json'),
      autoStateFile: path.join(dir, 'auto-state.json'),
    };
  }

  function getConfig() {
    const { configFile } = getConfigPaths();
    const raw = readJsonSafe(configFile, {});
    const envChannel = env.CR_UPDATE_CHANNEL === 'stable' || env.CR_UPDATE_CHANNEL === 'beta' ? env.CR_UPDATE_CHANNEL : null;
    const channel = envChannel || normalizeChannel(raw.channel);
    const hours = Number(raw.checkIntervalHours);
    const storedAutoInstall = typeof raw.autoInstall === 'boolean' ? raw.autoInstall : false;
    let autoInstall = storedAutoInstall;
    if (env.CR_AUTO_UPDATE_ENABLED === '0' || env.CR_AUTO_UPDATE_ENABLED === 'false') autoInstall = false;
    else if (env.CR_AUTO_UPDATE_ENABLED === '1' || env.CR_AUTO_UPDATE_ENABLED === 'true') autoInstall = true;

    return {
      autoInstall,
      autoInstallSetting: storedAutoInstall,
      channel,
      checkIntervalHours: Number.isFinite(hours) && hours >= 1 && hours <= 72 ? hours : 6,
      channelLockedByEnv: Boolean(envChannel),
    };
  }

  function getAutoState() {
    const { autoStateFile } = getConfigPaths();
    const raw = readJsonSafe(autoStateFile, {});
    return {
      lastAutoAttemptVersion: raw.lastAutoAttemptVersion || null,
      autoFailCount: Number(raw.autoFailCount) || 0,
      lastAutoError: raw.lastAutoError || null,
      lastAutoAttemptAt: raw.lastAutoAttemptAt || null,
    };
  }

  function saveAutoState(patch) {
    const next = { ...getAutoState(), ...patch };
    writeJsonAtomic(getConfigPaths().autoStateFile, next);
    return next;
  }

  function getPublicConfig() {
    const cfg = getConfig();
    const autoState = getAutoState();
    const runtime = getRuntimeInfo();
    let disabledByEnv = false;
    let envReason = null;
    if (isTruthyEnv(env.CR_DISABLE_AUTO_UPDATE) || env.CR_RUNTIME === 'desktop-local') {
      disabledByEnv = true;
      envReason = runtime.reason;
    } else if (env.CR_AUTO_UPDATE_ENABLED === '0' || env.CR_AUTO_UPDATE_ENABLED === 'false') {
      disabledByEnv = true;
      envReason = '环境变量 CR_AUTO_UPDATE_ENABLED 强制关闭了自动安装。';
    }
    return {
      ...cfg,
      canApply: runtime.canApply,
      runtimeReason: runtime.reason,
      disabledByEnv,
      envReason,
      ...autoState,
    };
  }

  function updateConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw Object.assign(new Error('配置参数必须是对象'), { statusCode: 400 });
    }
    if (patch.autoInstall !== undefined && typeof patch.autoInstall !== 'boolean') {
      throw Object.assign(new Error('autoInstall 必须是布尔值'), { statusCode: 400 });
    }
    if (patch.channel !== undefined && patch.channel !== 'beta' && patch.channel !== 'stable') {
      throw Object.assign(new Error('channel 只能是 beta 或 stable'), { statusCode: 400 });
    }
    if (patch.checkIntervalHours !== undefined) {
      const h = patch.checkIntervalHours;
      if (typeof h !== 'number' || !Number.isFinite(h) || !Number.isInteger(h) || h < 1 || h > 72) {
        throw Object.assign(new Error('checkIntervalHours 必须是 1–72 的整数'), { statusCode: 400 });
      }
    }
    const current = getConfig();
    if (patch.channel && patch.channel !== current.channel && current.channelLockedByEnv) {
      throw Object.assign(new Error('更新渠道已由环境变量 CR_UPDATE_CHANNEL 锁定'), { statusCode: 400 });
    }
    const { configFile } = getConfigPaths();
    const raw = readJsonSafe(configFile, {});
    const next = {
      autoInstall: patch.autoInstall !== undefined ? patch.autoInstall : (typeof raw.autoInstall === 'boolean' ? raw.autoInstall : false),
      channel: patch.channel || (raw.channel === 'stable' ? 'stable' : 'beta'),
      checkIntervalHours: patch.checkIntervalHours !== undefined ? patch.checkIntervalHours : (current.checkIntervalHours),
    };
    writeJsonAtomic(configFile, next);

    const changedChannel = next.channel !== current.channel;
    if (changedChannel) {
      lastSelectedRelease = null;
      state.latestVersion = null;
      state.hasUpdate = false;
      state.htmlUrl = null;
      state.assetName = null;
    }
    if (schedulerRunning && (changedChannel || next.checkIntervalHours !== current.checkIntervalHours)) {
      scheduleTimers();
    }
    return getPublicConfig();
  }

  function buildStatusExtras() {
    let repoName = deps.repo || 'BloretCrew/CrewRouter';
    try { repoName = repoName || getGitHubRepo(env); } catch (_) {}
    const cfg = getConfig();
    return {
      channel: cfg.channel,
      autoInstall: cfg.autoInstall,
      versionUrl: `${GITHUB_API_ORIGIN}/repos/${repoName}/releases`,
      packageUrl: state.htmlUrl || '',
    };
  }

  function getStatus() {
    return {
      phase: state.phase,
      message: state.message,
      progress: state.progress,
      currentVersion: state.currentVersion,
      latestVersion: state.latestVersion,
      latestName: state.latestName,
      latestTag: state.latestTag,
      hasUpdate: state.hasUpdate,
      canApply: state.canApply,
      reason: state.reason,
      error: state.error,
      lastCheckedAt: state.lastCheckedAt,
      updatedAt: state.updatedAt,
      htmlUrl: state.htmlUrl,
      prerelease: state.prerelease,
      packageAvailable: state.packageAvailable,
      assetName: state.assetName,
      ...buildStatusExtras(),
    };
  }

  function findServerAsset(assets, version) {
    if (!Array.isArray(assets)) return null;
    const expected = `crewrouter-direct-${version}.tar.gz`;
    return assets.find(a => a.name === expected)
      || assets.find(a => /^crewrouter-direct-.+\.tar\.gz$/.test(a.name))
      || null;
  }

  async function checkForUpdate(options = {}) {
    const cfg = getConfig();
    setState({
      phase: 'checking',
      message: '正在检查 GitHub 最新版本…',
      progress: 0,
      error: null,
    });

    const runtime = getRuntimeInfo();
    state.currentVersion = runtime.currentVersion;
    state.canApply = runtime.canApply;
    state.reason = runtime.reason;

    try {
      const result = await getClient().listReleases({ force: options.force !== false, maxAgeMs: options.maxAgeMs || 0 });
      const latest = selectRelease(result.releases, { channel: cfg.channel });
      const lastCheckedAt = new Date().toISOString();

      if (!latest) {
        lastSelectedRelease = null;
        setState({
          phase: 'up_to_date',
          message: `当前${cfg.channel === 'stable' ? '正式版' : ' Beta '}渠道暂无可用版本`,
          latestVersion: null,
          latestName: null,
          latestTag: null,
          body: null,
          htmlUrl: null,
          hasUpdate: false,
          prerelease: false,
          packageAvailable: false,
          assetName: null,
          lastCheckedAt,
          progress: 100,
          cached: Boolean(result.fromCache),
        });
        return { ...getStatus(), currentVersion: runtime.currentVersion, canApply: runtime.canApply, reason: runtime.reason, noReleaseForChannel: true, cached: Boolean(result.fromCache) };
      }

      lastSelectedRelease = latest;
      const asset = findServerAsset(latest.assets, latest.version);
      const cmp = compareSemver(runtime.currentVersion, latest.version);
      const hasUpdate = cmp < 0;
      const body = (latest.body || '').slice(0, 8000);

      let message = hasUpdate ? `发现新版本 ${latest.version}` : '已是最新版本';
      if (hasUpdate && !asset) message = `发现新版本 ${latest.version}，但该 Release 未包含服务端 tar.gz 更新包`;

      setState({
        phase: hasUpdate ? 'idle' : 'up_to_date',
        message,
        progress: hasUpdate ? 0 : 100,
        latestVersion: latest.version,
        latestName: latest.name,
        latestTag: latest.tagName,
        hasUpdate,
        htmlUrl: latest.htmlUrl || null,
        body,
        prerelease: Boolean(latest.prerelease),
        packageAvailable: Boolean(asset),
        assetName: asset ? asset.name : null,
        lastCheckedAt,
        error: null,
      });

      Logger.success(`[update] 检查完成: channel=${cfg.channel} local=${runtime.currentVersion} remote=${latest.version} hasUpdate=${hasUpdate} canApply=${runtime.canApply}`);

      return {
        ...getStatus(),
        currentVersion: runtime.currentVersion,
        latestVersion: latest.version,
        canApply: runtime.canApply,
        reason: runtime.reason,
        htmlUrl: latest.htmlUrl || null,
        body,
        tagName: latest.tagName,
        publishedAt: latest.publishedAt || '',
        packageAvailable: Boolean(asset),
        assetName: asset ? asset.name : null,
        isDocker: runtime.isDocker,
        fromSource: runtime.fromSource,
        appRoot: runtime.appRoot,
        cached: Boolean(result.fromCache),
        ...(result.stale ? { stale: true, message: '版本服务暂不可用，显示上次检查结果' } : {}),
      };
    } catch (err) {
      const msg = err.response ? `版本检查失败: HTTP ${err.response.status}` : `版本检查失败: ${err.message}`;
      Logger.warn(`[update] ${msg}`);
      if (state.latestVersion && lastSelectedRelease) {
        setState({ phase: 'idle', message: '版本检查暂不可用，显示上次检查结果', error: msg, progress: 0 });
        return { ...getStatus(), currentVersion: state.currentVersion || runtime.currentVersion, cached: true, error: msg };
      }
      setState({ phase: 'idle', message: '', error: msg, progress: 0 });
      throw Object.assign(new Error(msg), { statusCode: err.statusCode || 502 });
    }
  }

  /**
   * 带白名单与逐跳校验的重定向请求（≤5 跳，跨域剥离 Authorization）。
   */
  async function requestWithRedirects(startUrl, { headers = {}, maxBytes, timeoutMs = 10 * 60 * 1000 } = {}) {
    let current = validateDownloadUrl(startUrl);
    let redirects = 0;
    while (true) {
      const reqHeaders = {
        'User-Agent': `CrewRouter-Updater/${state.currentVersion || 'unknown'}`,
        ...headers,
      };
      if (current.hostname !== 'api.github.com') delete reqHeaders.Authorization;

      const rawResp = await transport(current.toString(), { headers: reqHeaders, maxBytes, timeoutMs });
      let stream = rawResp.stream || rawResp.data;
      if (stream && !(stream instanceof Readable) && !stream.pipe) {
        stream = Readable.from(Buffer.isBuffer(stream) ? stream : Buffer.from(String(stream)));
      }
      const cleanup = () => {
        try { rawResp.cleanup?.(); } catch (_) {}
      };
      const status = rawResp.status;

      if ([301, 302, 303, 307, 308].includes(status)) {
        try { stream.destroy(); } catch (_) {}
        cleanup();
        const location = getHeader(rawResp.headers, 'location');
        if (!location) throw new Error('重定向响应缺少 Location 头');
        redirects++;
        if (redirects > MAX_REDIRECTS) {
          throw new Error(`下载重定向次数超过上限（${MAX_REDIRECTS} 次）`);
        }
        current = validateDownloadUrl(new URL(location, current).toString());
        continue;
      }

      if (status !== 200) {
        try { stream.resume ? stream.resume() : stream.destroy(); } catch (_) {}
        cleanup();
        throw new Error(`下载失败: HTTP ${status}`);
      }
      return { stream, cleanup, headers: rawResp.headers || {}, finalUrl: current.toString() };
    }
  }

  function assetDownloadUrls(asset) {
    if (typeof asset === 'string') return [asset];
    return [asset.browserDownloadUrl || asset.browser_download_url, asset.url].filter(Boolean);
  }

  async function downloadPackage(assetOrUrl, destFile) {
    const urls = assetDownloadUrls(assetOrUrl);
    if (!urls.length) throw new Error('更新资产缺少下载地址');
    let lastErr = null;
    for (const url of urls) {
      try {
        return await downloadSinglePackage(url, destFile);
      } catch (err) {
        lastErr = err;
        Logger.warn(`[update] 下载地址失败，尝试备用地址（如有）: ${url} -> ${err.message}`);
        rmrf(destFile);
        rmrf(`${destFile}.part`);
      }
    }
    throw lastErr;
  }

  async function downloadSinglePackage(url, destFile) {
    const headers = { Accept: 'application/octet-stream' };
    const token = env.CR_UPDATE_GITHUB_TOKEN || env.GITHUB_TOKEN || '';
    if (token) headers.Authorization = `Bearer ${token}`;

    ensureDir(path.dirname(destFile));
    const partialFile = `${destFile}.part`;
    rmrf(partialFile);
    rmrf(destFile);

    setState({ phase: 'downloading', message: '正在下载更新包…', progress: 5, error: null });
    const res = await requestWithRedirects(url, { headers, maxBytes: MAX_UPDATE_ARCHIVE_BYTES });
    try {
      const total = parseInt(getHeader(res.headers, 'content-length') || '0', 10) || 0;
      if (total > MAX_UPDATE_ARCHIVE_BYTES) throw new Error('更新包超过 32 MiB 限制');

      let received = 0;
      const limiter = new Transform({
        transform(chunk, encoding, callback) {
          received += chunk.length;
          if (received > MAX_UPDATE_ARCHIVE_BYTES) {
            callback(new Error('更新包超过 32 MiB 限制'));
            return;
          }
          if (total > 0) {
            const pct = Math.min(45, 5 + Math.floor((received / total) * 40));
            if (pct !== state.progress) {
              state.progress = pct;
              state.message = `正在下载更新包… ${Math.round((received / total) * 100)}%`;
            }
          }
          callback(null, chunk);
        },
      });
      try {
        await pipeline(res.stream, limiter, fs.createWriteStream(partialFile, { flags: 'wx', mode: 0o600 }));
      } catch (err) {
        rmrf(partialFile);
        throw new Error(`下载更新包失败: ${err.message}`);
      }
      const size = fs.statSync(partialFile).size;
      if (size < 100) {
        rmrf(partialFile);
        throw new Error(`下载的更新包过小（${size} 字节），可能不是有效文件`);
      }
      fs.renameSync(partialFile, destFile);
      setState({ phase: 'downloading', message: `下载完成（${(size / 1024 / 1024).toFixed(2)} MB）`, progress: 50 });
      return { path: destFile, size };
    } finally {
      res.cleanup();
    }
  }

  async function downloadBuffer(url, { maxBytes = MAX_SUMS_BYTES, headers = {} } = {}) {
    const res = await requestWithRedirects(url, { headers, maxBytes });
    try {
      const chunks = [];
      let received = 0;
      for await (const chunk of res.stream) {
        received += chunk.length;
        if (received > maxBytes) throw new Error('下载内容超过大小限制');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      try { res.stream.destroy(); } catch (_) {}
      res.cleanup();
    }
  }

  async function downloadAssetBuffer(asset, { maxBytes = MAX_SUMS_BYTES, headers = {} } = {}) {
    const urls = assetDownloadUrls(asset);
    const h = { ...headers };
    const token = env.CR_UPDATE_GITHUB_TOKEN || env.GITHUB_TOKEN || '';
    if (token) h.Authorization = `Bearer ${token}`;
    let lastErr = null;
    for (const url of urls) {
      try {
        return await downloadBuffer(url, { maxBytes, headers: h });
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('校验文件下载地址缺失');
  }

  async function verifyReleasePackageSha256(filePath, asset, releaseAssets) {
    const sumsAsset = (releaseAssets || []).find(a => a.name === 'SHA256SUMS-server.txt')
      || (releaseAssets || []).find(a => a.name === 'SHA256SUMS.txt');
    if (!sumsAsset) {
      throw new Error('Release 缺少 SHA256SUMS-server.txt 校验文件，已拒绝安装');
    }
    const text = await downloadAssetBuffer(sumsAsset, {
      maxBytes: MAX_SUMS_BYTES,
      headers: { Accept: 'application/octet-stream' },
    });
    const sums = parseSha256Sums(text);
    const expected = sums.get(asset.name) || sums.get(path.posix.basename(asset.name));
    if (!expected) {
      throw new Error(`SHA256SUMS 中未找到更新包 ${asset.name} 的校验值`);
    }

    const actual = await new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const s = fs.createReadStream(filePath);
      s.on('data', c => hash.update(c));
      s.on('error', reject);
      s.on('end', () => resolve(hash.digest('hex')));
    });
    const aBuf = Buffer.from(actual, 'hex');
    const eBuf = Buffer.from(expected, 'hex');
    if (aBuf.length !== eBuf.length || !crypto.timingSafeEqual(aBuf, eBuf)) {
      rmrf(filePath);
      throw new Error('更新包 SHA256 校验失败，文件可能已损坏或被篡改');
    }
    Logger.success(`[update] SHA256 校验通过: ${asset.name}`);
    return true;
  }

  async function extractPackage(tarPath, extractDir) {
    setState({ phase: 'extracting', message: '正在解压更新包…', progress: 55, error: null });
    rmrf(extractDir);
    await extractTarGzSafe(tarPath, extractDir);
    const payloadRoot = findPayloadRoot(extractDir);
    if (!payloadRoot) {
      throw new Error('解压后未找到有效程序目录（需要包含 server.js 与 package.json 的目录）');
    }
    const pkgStat = fs.lstatSync(path.join(payloadRoot, 'package.json'));
    const srvStat = fs.lstatSync(path.join(payloadRoot, 'server.js'));
    if (!pkgStat.isFile() || !srvStat.isFile()) {
      throw new Error('解压后的 server.js 或 package.json 不是普通文件');
    }
    Logger.success(`[update] 定位 payload: ${payloadRoot}`);
    setState({ phase: 'extracting', message: '解压完成', progress: 65 });
    return payloadRoot;
  }

  function listOverwriteEntries(payloadRoot) {
    return fs.readdirSync(payloadRoot)
      .filter(name => !PRESERVE_NAMES.has(name) && name !== 'start.sh' && !name.startsWith('.update-'))
      .sort();
  }

  function resolveStartShSource(payloadRoot) {
    const candidates = [
      path.join(path.dirname(payloadRoot), 'start.sh'),
      path.join(payloadRoot, 'start.sh'),
    ];
    return candidates.find(p => fs.existsSync(p)) || null;
  }

  function backupCurrent(appRoot, entries, payloadRoot) {
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(Date.now() % 1000).padStart(3, '0')}`;
    const backupDir = path.join(appRoot, 'data', 'updates', `backup-${stamp}`);
    ensureDir(backupDir);
    Logger.info(`[update] 备份当前程序 → ${backupDir}`);

    const backedUp = [];
    for (const name of entries) {
      const src = path.join(appRoot, name);
      if (!fs.existsSync(src)) continue;
      try {
        copyRecursive(src, path.join(backupDir, name));
        backedUp.push(name);
      } catch (err) {
        throw new Error(`备份 ${name} 失败: ${err.message}`);
      }
    }

    const parentStart = path.join(path.dirname(appRoot), 'start.sh');
    let hadParentStart = false;
    const startSrc = payloadRoot ? resolveStartShSource(payloadRoot) : null;
    if (startSrc && canWriteDir(path.dirname(appRoot)) && fs.existsSync(parentStart)) {
      try {
        fs.copyFileSync(parentStart, path.join(backupDir, '__parent_start.sh__'));
        hadParentStart = true;
      } catch (_) {}
    }

    writeJsonAtomic(path.join(backupDir, 'manifest.json'), { backedUp, allEntries: entries, hadParentStart });
    return backupDir;
  }

  function restoreBackup(appRoot, backupDir, fallbackEntries = []) {
    if (!backupDir || !fs.existsSync(backupDir)) return;
    const manifest = readJsonSafe(path.join(backupDir, 'manifest.json'), null);
    const backedUp = new Set(manifest?.backedUp || manifest?.entries || []);
    const allEntries = manifest?.allEntries || fallbackEntries;
    Logger.warn(`[update] 尝试从备份回滚: ${backupDir}`);
    for (const name of allEntries) {
      const dest = path.join(appRoot, name);
      try {
        rmrf(dest);
        if (backedUp.has(name) || (!manifest && fs.existsSync(path.join(backupDir, name)))) {
          copyRecursive(path.join(backupDir, name), dest);
        }
        Logger.info(`[update] 已回滚: ${name}`);
      } catch (err) {
        Logger.error(`[update] 回滚 ${name} 失败: ${err.message}`);
      }
    }
    if (manifest?.hadParentStart) {
      try {
        const destStart = path.join(path.dirname(appRoot), 'start.sh');
        fs.copyFileSync(path.join(backupDir, '__parent_start.sh__'), destStart);
        fs.chmodSync(destStart, 0o755);
      } catch (err) {
        Logger.warn(`[update] 回滚上级 start.sh 失败: ${err.message}`);
      }
    }
  }

  function installPayload(payloadRoot, appRoot, entries) {
    setState({ phase: 'installing', message: '正在安装更新文件…', progress: 70, error: null });
    for (const name of entries) {
      if (PRESERVE_NAMES.has(name)) continue;
      const src = path.join(payloadRoot, name);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(appRoot, name);
      try {
        rmrf(dest);
        copyRecursive(src, dest);
      } catch (err) {
        throw new Error(`安装 ${name} 失败: ${err.message}`);
      }
    }

    const startSrc = resolveStartShSource(payloadRoot);
    const parentDir = path.dirname(appRoot);
    const startDest = path.join(parentDir, 'start.sh');
    if (startSrc && canWriteDir(parentDir) && (fs.existsSync(startDest) || path.basename(parentDir).toLowerCase().includes('crewrouter'))) {
      try {
        fs.copyFileSync(startSrc, startDest);
        fs.chmodSync(startDest, 0o755);
        Logger.info(`[update] 已更新 start.sh → ${startDest}`);
      } catch (err) {
        Logger.warn(`[update] 更新 start.sh 失败: ${err.message}`);
      }
    }

    setState({ phase: 'installing', message: '文件安装完成', progress: 80 });
  }

  function pruneOldBackups(appRoot) {
    try {
      const updatesDir = path.join(appRoot, 'data', 'updates');
      const names = fs.readdirSync(updatesDir)
        .filter(n => /^backup-\d{4}-\d{2}-/.test(n) && fs.statSync(path.join(updatesDir, n)).isDirectory())
        .sort()
        .reverse();
      for (const name of names.slice(BACKUP_KEEP_COUNT)) {
        rmrf(path.join(updatesDir, name));
      }
    } catch (_) {}
  }

  function depsChanged(oldPkgPath, newPkgPath) {
    try {
      if (!fs.existsSync(oldPkgPath) || !fs.existsSync(newPkgPath)) return true;
      const oldDeps = JSON.parse(fs.readFileSync(oldPkgPath, 'utf8')).dependencies || {};
      const newDeps = JSON.parse(fs.readFileSync(newPkgPath, 'utf8')).dependencies || {};
      return JSON.stringify(oldDeps) !== JSON.stringify(newDeps);
    } catch (_) {
      return true;
    }
  }

  async function maybeNpmInstall(appRoot, backupDir) {
    const oldPkg = backupDir ? path.join(backupDir, 'package.json') : null;
    const newPkg = path.join(appRoot, 'package.json');
    if (oldPkg && !depsChanged(oldPkg, newPkg)) {
      Logger.info('[update] package.json dependencies 未变化，跳过 npm install');
      return;
    }
    setState({ phase: 'installing', message: '正在安装依赖（npm install）…', progress: 85 });
    if (typeof deps.runNpmImpl === 'function') {
      await deps.runNpmImpl(appRoot);
      Logger.success('[update] npm install 完成（注入实现）');
      return;
    }
    await runCmd('npm', ['install', '--omit=dev', '--no-fund', '--no-audit'], { cwd: appRoot, timeout: 10 * 60 * 1000 });
    Logger.success('[update] npm install 完成');
  }

  function scheduleRestartDefault(appRoot) {
    setState({ phase: 'restarting', message: '即将重启服务…', progress: 95 });
    const underSystemd = !!(env.INVOCATION_ID || env.JOURNAL_STREAM);
    const underProcessManager = underSystemd || !!env.PM2_HOME || !!env.PM2_JSON_PROCESSING || env.CR_UPDATE_RESTART_MODE === 'exit-only';
    if (underProcessManager) {
      Logger.info('[update] 检测到进程管理器，仅退出进程由其负责拉起新版本');
      setTimeout(() => process.exit(0), 800);
      return;
    }
    const configuredPort = Number(config.app?.port);
    const port = Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535 ? configuredPort : 20003;
    const nodeBin = process.execPath;
    const serverEntry = path.join(appRoot, 'server.js');
    const helperPath = path.join(appRoot, 'data', 'updates', `restart-${process.pid}.sh`);
    ensureDir(path.dirname(helperPath));
    const script = `#!/bin/bash
# CrewRouter 自动更新重启助手
set -e
APP_DIR=${shellQuote(appRoot)}
NODE_BIN=${shellQuote(nodeBin)}
ENTRY=${shellQuote(serverEntry)}
PORT=${port}
LOG_FILE="$APP_DIR/data/updates/restart.log"
mkdir -p "$(dirname "$LOG_FILE")"
for i in $(seq 1 60); do
  if command -v ss >/dev/null 2>&1; then
    if ! ss -ltn 2>/dev/null | grep -qE ":\${PORT}[[:space:]]"; then break; fi
  elif command -v lsof >/dev/null 2>&1; then
    if ! lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then break; fi
  else
    sleep 1
    break
  fi
  sleep 0.5
done
sleep 0.5
cd "$APP_DIR"
exec "$NODE_BIN" "$ENTRY" >> "$LOG_FILE" 2>&1
`;
    fs.writeFileSync(helperPath, script, { mode: 0o755 });
    const child = spawn('bash', [helperPath], { detached: true, stdio: 'ignore', cwd: appRoot, env: process.env });
    child.unref();
    setTimeout(() => process.exit(0), 800);
  }

  async function applyUpdate(options = {}) {
    const isAuto = Boolean(options.isAuto);
    if (applyLock) {
      throw Object.assign(new Error('已有更新任务正在进行'), { statusCode: 409 });
    }
    applyLock = true;
    let backupDir = null;
    const runtime = getRuntimeInfo();
    let entries = [];

    try {
      if (!runtime.canApply) {
        throw Object.assign(new Error(runtime.reason || '当前环境不支持一键更新'), { statusCode: 400 });
      }
      const check = await checkForUpdate({ force: true });
      if (!check.hasUpdate) {
        throw Object.assign(new Error(check.noReleaseForChannel ? '当前渠道暂无可用更新版本' : '当前已是最新版本，无需更新'), { statusCode: 400 });
      }
      const latest = lastSelectedRelease;
      const asset = findServerAsset(latest?.assets, check.latestVersion);
      if (!asset) {
        throw Object.assign(new Error(`Release 未包含服务端更新包 crewrouter-direct-${check.latestVersion}.tar.gz`), { statusCode: 400 });
      }

      const appRoot = runtime.appRoot;
      const workDir = path.join(appRoot, 'data', 'updates');
      const archivePath = path.join(workDir, 'download', asset.name || `crewrouter-direct-${check.latestVersion}.tar.gz`);
      const extractDir = path.join(workDir, 'extract');

      ensureDir(workDir);
      await downloadPackage(asset, archivePath);
      await verifyReleasePackageSha256(archivePath, asset, latest.assets);
      const payloadRoot = await extractPackage(archivePath, extractDir);

      entries = listOverwriteEntries(payloadRoot);
      backupDir = backupCurrent(appRoot, entries, payloadRoot);
      installPayload(payloadRoot, appRoot, entries);
      await maybeNpmInstall(appRoot, backupDir);

      pruneOldBackups(appRoot);
      if (isAuto) {
        saveAutoState({ lastAutoAttemptVersion: check.latestVersion, autoFailCount: 0, lastAutoError: null, lastAutoAttemptAt: new Date().toISOString() });
      }

      setState({
        phase: 'restarting',
        message: '更新安装完成，正在重启…',
        progress: 95,
        hasUpdate: false,
        currentVersion: state.latestVersion || check.latestVersion,
      });

      try { rmrf(extractDir); } catch (_) {}

      const doRestart = deps.restartImpl || scheduleRestartDefault;
      setImmediate(() => {
        try {
          doRestart(appRoot);
        } catch (e) {
          Logger.error(`[update] 调度重启失败: ${e.message}`);
          setState({ phase: 'error', message: e.message, error: e.message });
          applyLock = false;
        }
      });

      return {
        success: true,
        restarting: true,
        fromVersion: check.currentVersion,
        toVersion: check.latestVersion,
        message: '更新安装完成，服务即将重启',
      };
    } catch (err) {
      Logger.error(`[update] 应用更新失败: ${err.message}`);
      if (backupDir && runtime.appRoot) {
        try { restoreBackup(runtime.appRoot, backupDir, entries); } catch (re) {
          Logger.error(`[update] 回滚失败: ${re.message}`);
        }
      }
      if (isAuto) {
        try {
          const prev = getAutoState();
          const targetVersion = state.latestVersion || prev.lastAutoAttemptVersion;
          const count = prev.lastAutoAttemptVersion === targetVersion ? prev.autoFailCount + 1 : 1;
          saveAutoState({
            lastAutoAttemptVersion: targetVersion,
            autoFailCount: count,
            lastAutoError: err.message,
            lastAutoAttemptAt: new Date().toISOString(),
          });
        } catch (se) {
          Logger.warn(`[update] 记录自动更新失败状态失败: ${se.message}`);
        }
      }
      setState({ phase: 'error', message: err.message, error: err.message, progress: 0 });
      applyLock = false;
      if (!err.statusCode) err.statusCode = 500;
      throw err;
    }
  }

  async function runScheduledCheck() {
    if (applyLock || state.phase === 'restarting') {
      return { skipped: 'busy' };
    }
    const cfg = getConfig();
    let check;
    try {
      check = await checkForUpdate({ force: true });
    } catch (err) {
      Logger.warn(`[update] 定时版本检查失败: ${err.message}`);
      return { error: err.message };
    }
    if (!cfg.autoInstall) {
      return { autoInstall: false, hasUpdate: check.hasUpdate, latestVersion: check.latestVersion };
    }
    const runtime = getRuntimeInfo();
    if (!runtime.canApply) {
      return { autoInstall: true, skipped: 'canApply=false', reason: runtime.reason };
    }
    if (!check.hasUpdate) {
      return { autoInstall: true, skipped: 'up_to_date', latestVersion: check.latestVersion };
    }

    const autoState = getAutoState();
    if (autoState.lastAutoAttemptVersion === check.latestVersion && autoState.autoFailCount >= maxFailCount) {
      Logger.warn(`[update] 版本 v${check.latestVersion} 自动更新已连续失败 ${autoState.autoFailCount} 次，已熔断；可手动点击一键更新重试`);
      return { autoInstall: true, skipped: 'circuit-breaker', version: check.latestVersion };
    }

    Logger.info(`[update] 自动安装已开启，开始自动更新到 v${check.latestVersion}`);
    try {
      return await applyUpdate({ isAuto: true });
    } catch (err) {
      Logger.error(`[update] 自动更新失败（v${check.latestVersion}）: ${err.message}`);
      return { autoInstall: true, error: err.message, version: check.latestVersion };
    }
  }

  function scheduleTimers() {
    if (startTimer) { clearTimeoutFn(startTimer); startTimer = null; }
    if (updateTimer) { clearIntervalFn(updateTimer); updateTimer = null; }
    const intervalMs = getConfig().checkIntervalHours * 3600 * 1000;
    startTimer = setTimeoutFn(() => {
      startTimer = null;
      runScheduledCheck().catch(err => Logger.warn(`[update] 首次自动检查失败: ${err.message}`));
    }, initialDelayMs);
    updateTimer = setIntervalFn(() => {
      runScheduledCheck().catch(err => Logger.warn(`[update] 定时自动检查失败: ${err.message}`));
    }, intervalMs);
    startTimer?.unref?.();
    updateTimer?.unref?.();
  }

  function start() {
    if (schedulerRunning) return false;
    schedulerRunning = true;
    scheduleTimers();
    Logger.info(`[update] 自动更新调度已启动（每 ${getConfig().checkIntervalHours} 小时检查一次，自动安装=${getConfig().autoInstall ? '开启' : '关闭'}）`);
    return true;
  }

  function stop() {
    schedulerRunning = false;
    if (startTimer) { clearTimeoutFn(startTimer); startTimer = null; }
    if (updateTimer) { clearIntervalFn(updateTimer); updateTimer = null; }
    return true;
  }

  function isSchedulerRunning() {
    return schedulerRunning;
  }

  function getRepoName() {
    try { return getGitHubRepo(env); } catch { return 'BloretCrew/CrewRouter'; }
  }

  return {
    checkForUpdate,
    applyUpdate,
    getStatus,
    getRuntimeInfo,
    getConfig: getPublicConfig,
    updateConfig,
    start,
    stop,
    runScheduledCheck,
    isSchedulerRunning,
    compareSemver,
    parseSemver,
    // 供测试与安全审计直接调用的内部能力（与生产路径同一实现）
    verifySha256: verifyReleasePackageSha256,
    downloadPackage,
    downloadBuffer,
    downloadAssetBuffer,
    extractPackage,
    listOverwriteEntries,
    findPayloadRoot,
    isAllowedDownloadHost,
    get repoName() { return getRepoName(); },
    get versionUrl() { return `${GITHUB_API_ORIGIN}/repos/${getRepoName()}/releases`; },
    UPDATE_VERSION_URL: `${GITHUB_API_ORIGIN}/repos/BloretCrew/CrewRouter/releases`,
    UPDATE_PACKAGE_URL: '',
  };
}

const defaultUpdater = createUpdater();

module.exports = {
  ...defaultUpdater,
  createUpdater,
  parseSemver,
  compareSemver,
};
