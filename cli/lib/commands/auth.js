'use strict';

const {
  loadConfig,
  saveRemoteProfile,
  ensureLocalProfile,
  setActiveProfile,
  getSession,
  clearSession,
  normalizeBaseUrl,
  isLoopbackBase,
} = require('../config');
const { createContext, persistClientSession, ensureAuthenticated, openBrowser } = require('../context');
const { CLIENT_ID, DEVICE_GRANT, LOW_SCOPE, CLI_SCOPE, discoverOAuth, sameOrigin, requestOAuthForm, localDevice } = require('../oauth');
const { loginPassword, completeTwoFactor, loginApiKey, logout, verifyOAuth, TwoFactorRequired } = require('../auth');
const { probeHealth } = require('../service');
const { ask, askSecret, readAll } = require('../input');
const { printJson, success, describeError } = require('../output');
const { bold, green, yellow, dim } = require('../format');

function createAbortError(message = '已取消 OAuth 设备授权等待') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function wait(ms, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function loginDeviceCode(context, { json = false, lowScope = false, maxPolls = 360, onProgress = null, signal = null } = {}) {
  const base = context.client.baseUrl;
  const discovery = await discoverOAuth(base, context.client.timeoutMs);
  if (!lowScope && !discovery.account) throw new Error('该实例只支持旧版网关 OAuth，请使用 --oauth-low-scope。');
  const scope = lowScope ? LOW_SCOPE : CLI_SCOPE;
  const started = await requestOAuthForm(discovery.deviceEndpoint, { client_id: CLIENT_ID, scope, ...localDevice() });
  if (started.statusCode < 200 || started.statusCode >= 300 || !started.json?.device_code || !started.json?.user_code || !started.json?.verification_uri) {
    throw new Error(`设备授权申请失败：${started.json?.error_description || started.json?.error || `HTTP ${started.statusCode}`}`);
  }
  const grant = started.json;
  const verificationUri = sameOrigin(grant.verification_uri, base);
  const verificationUrl = grant.verification_uri_complete ? sameOrigin(grant.verification_uri_complete, base) : verificationUri;

  if (typeof onProgress === 'function') {
    await onProgress({ type: 'authorization-required', verificationUrl, userCode: grant.user_code, expiresIn: Number(grant.expires_in) || 600, interval: Number(grant.interval) || 5 });
  }
  if (!json && !onProgress) {
    console.log(`请在浏览器打开：${verificationUrl}`);
    console.log(`输入用户码：${grant.user_code}`);
    if (!openBrowser(verificationUrl)) console.log(dim('无法自动打开浏览器，请复制上面的地址。'));
    console.log('等待浏览器确认授权……');
  } else if (json && !onProgress) {
    console.error(`请在浏览器打开：${verificationUrl}`);
    console.error(`输入用户码：${grant.user_code}`);
  }

  const expiresAt = Date.now() + (Number(grant.expires_in) || 600) * 1000;
  let intervalMs = Math.max(1, Number(grant.interval) || 5) * 1000;
  let token = null;
  for (let attempt = 0; attempt < maxPolls && Date.now() < expiresAt; attempt++) {
    if (signal?.aborted) throw createAbortError();
    await wait(Math.min(intervalMs, Math.max(0, expiresAt - Date.now())), signal);
    if (signal?.aborted) throw createAbortError();
    const response = await requestOAuthForm(discovery.tokenEndpoint, {
      grant_type: DEVICE_GRANT,
      client_id: CLIENT_ID,
      device_code: grant.device_code,
    });
    const result = response.json || {};
    if (response.statusCode >= 200 && response.statusCode < 300 && result.access_token && /^Bearer$/i.test(result.token_type || '')) {
      token = result;
      break;
    }
    switch (result.error) {
      case 'authorization_pending':
        continue;
      case 'slow_down':
        intervalMs += 5000;
        continue;
      case 'access_denied':
        throw new Error('用户拒绝了设备授权');
      case 'expired_token':
        throw new Error('设备授权码已过期，请重新执行 cr login --oauth');
      default:
        throw new Error(`OAuth 设备授权失败：${result.error_description || result.error || `HTTP ${response.statusCode}`}`);
    }
  }
  if (!token) throw new Error('等待设备授权超时，请重新执行 cr login --oauth');
  if (context.client.baseUrl !== base || signal?.aborted) throw createAbortError();
  const expiresIn = Number(token.expires_in) || 0;
  context.client.setOAuthToken(token.access_token, {
    oauthRefreshToken: token.refresh_token, oauthAccount: discovery.account,
    oauthScopes: String(token.scope || scope).split(/\s+/), oauthExpiresAt: expiresIn ? Date.now() + expiresIn * 1000 : 0,
    username: discovery.account ? '' : 'OAuth 网关用户',
  });
  try { await verifyOAuth(context.client); } catch (error) {
    context.client.clearAuth();
    throw error;
  }
  context.saved = persistClientSession(context);
  const effectiveScope = context.client.oauthScopes.join(' ');
  if (typeof onProgress === 'function') await onProgress({ type: 'approved', scope: effectiveScope, expiresIn });
  if (!json && !onProgress) {
    console.log(green(`OAuth 设备码登录成功：${context.client.username}`));
    console.log(dim(`实际权限：${effectiveScope}；访问令牌有效期约 ${expiresIn} 秒。`));
  }
  return 0;
}

function profileNameFromUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/[^A-Za-z0-9.-]/g, '-');
    return host && host !== '127.0.0.1' && host !== 'localhost' ? host : 'remote';
  } catch (_) { return 'remote'; }
}

function prepareProfile(args) {
  let cfg = loadConfig();
  if (args.url) {
    const url = normalizeBaseUrl(args.url);
    const name = args.profile || args.name || profileNameFromUrl(url);
    saveRemoteProfile(name, url, { makeCurrent: true, displayName: args.name });
    return { cfg: loadConfig(), name };
  }
  if (args.profile) {
    if (!cfg.profiles[args.profile]) throw new Error(`profile 不存在：${args.profile}`);
    setActiveProfile(args.profile, cfg);
    return { cfg: loadConfig(), name: args.profile };
  }
  const envUrl = process.env.CREWROUTER_URL || process.env.CR_URL;
  if (envUrl) {
    const url = normalizeBaseUrl(envUrl);
    const name = profileNameFromUrl(url);
    saveRemoteProfile(name, url, { makeCurrent: true });
    return { cfg: loadConfig(), name };
  }
  if (!cfg.currentProfile) {
    cfg = ensureLocalProfile({ port: args.port, configPath: args.config, makeCurrent: true });
    return { cfg, name: cfg.currentProfile };
  }
  return { cfg, name: cfg.currentProfile };
}

async function readSecretInput(args, kind) {
  if (kind === 'api-key') {
    const apiKeyArg = args['api-key'] !== undefined ? args['api-key'] : args.apiKey;
    if (apiKeyArg !== undefined) {
      if (typeof apiKeyArg !== 'string' || !apiKeyArg) throw new Error('--api-key 需要一个值，或改用 --api-key-stdin');
      return apiKeyArg;
    }
    if (args['api-key-stdin']) {
      const value = (await readAll()).trim();
      if (!value) throw new Error('stdin 中没有 API Key');
      return value;
    }
    return (await askSecret('API Key：')).trim();
  }
  if (args.password) throw new Error('出于安全考虑不支持通过 --password 传递密码，请使用 --password-stdin 或交互输入');
  if (args['password-stdin']) {
    const value = (await readAll()).replace(/\r?\n$/, '');
    if (!value) throw new Error('stdin 中没有密码');
    return value;
  }
  return askSecret('密码：');
}

async function loginCommand(args, { json = false } = {}) {
  const oauthMode = args.oauth === true || args['oauth-low-scope'] === true || args.method === 'oauth';
  if (oauthMode && args.url && !args.profile && !args.name) {
    throw new Error('OAuth 登录的 token 需要保存在命名 profile；请同时指定 --profile NAME');
  }
  if (oauthMode && !args.profile && !args.name && !loadConfig().currentProfile && !process.env.CREWROUTER_URL && !process.env.CR_URL) {
    throw new Error('OAuth 登录需要命名 profile；请使用 --profile NAME --url URL');
  }
  const { cfg, name } = prepareProfile(args);
  const context = createContext({ ...args, url: null, profile: name });
  const health = await probeHealth(context.client.baseUrl, { timeoutMs: 2000 });
  if (!health.ok) throw new Error(`无法连接 ${context.client.baseUrl}：${health.error || '连接失败'}`);
  if (/^http:/i.test(context.client.baseUrl) && !isLoopbackBase(context.client.baseUrl)) {
    console.log(yellow('警告：远程 HTTP 连接不会加密密码或会话 Cookie，生产环境请使用 HTTPS。'));
  }
  if (health.setup && (health.setup.needsSetup || health.setup.needsEdition)) {
    console.log(yellow(`实例尚未完成初始化，请先在浏览器打开 ${context.client.baseUrl}/setup`));
    return 1;
  }
  const methods = health.instance && health.instance.auth && Array.isArray(health.instance.auth.methods)
    ? health.instance.auth.methods : ['password'];
  const apiKeyMode = Boolean(args['api-key'] || args.apiKey || args['api-key-stdin']) || args.method === 'api-key';
  if (apiKeyMode && oauthMode) throw new Error('不能同时指定 OAuth 和 API Key 登录方式');
  if (oauthMode) {
    const result = await loginDeviceCode(context, { json, lowScope: args['oauth-low-scope'] === true });
    if (json) {
      printJson(success(name, {
        profile: name,
        baseUrl: context.client.baseUrl,
        username: context.client.username,
        isAdmin: context.client.isAdmin,
        authType: context.client.authType(),
        scope: context.client.oauthScopes.join(' '),
      }));
    }
    return result;
  }
  let me;
  if (apiKeyMode) {
    const key = await readSecretInput(args, 'api-key');
    me = await loginApiKey(context.client, key);
  } else {
    if (!methods.includes('password')) {
      throw new Error(`该实例未启用密码登录（支持：${methods.join(', ') || '未知'}）。请使用 cr login --oauth、cr login --api-key-stdin 或浏览器登录。`);
    }
    const login = args.username || process.env.CREWROUTER_USERNAME || process.env.CR_USERNAME || (await ask('用户名或邮箱：')).trim();
    if (!login) throw new Error('用户名不能为空');
    const password = await readSecretInput(args, 'password');
    try {
      me = await loginPassword(context.client, { login, password });
    } catch (error) {
      if (error instanceof TwoFactorRequired) {
        const code = args.otp || (await askSecret('TOTP 六位验证码：')).trim();
        me = await completeTwoFactor(context.client, error.userId, code);
      } else throw error;
    }
  }
  persistClientSession(context, { username: me && me.username ? me.username : context.client.username, isAdmin: context.client.isAdmin });
  if (json) {
    printJson(success(name, {
      profile: name,
      baseUrl: context.client.baseUrl,
      username: me && me.username ? me.username : context.client.username,
      isAdmin: context.client.isAdmin,
      authType: context.client.authType(),
      warning: context.client.authWarning || '',
    }));
    return 0;
  }
  console.log(green(`已登录：${me && me.username ? me.username : context.client.username}${context.client.isAdmin === true ? '（管理员）' : ''}`));
  if (context.client.authWarning) console.log(yellow(context.client.authWarning));
  console.log(`Profile：${name} · ${context.client.baseUrl}`);
  console.log(dim('会话凭证已保存到 0600 权限的 sessions.json；不会保存密码。'));
  return 0;
}

async function logoutCommand(args, { json = false } = {}) {
  const context = createContext(args);
  const existed = Boolean(context.saved);
  await logout(context.client);
  if (!context.target.adHoc) clearSession(context.profileName);
  if (json) { printJson(success(context.profileName, { loggedOut: true, existed })); return 0; }
  console.log(existed ? '已退出登录并删除本地会话。' : dim('当前 profile 没有保存的登录会话。'));
  return 0;
}

async function connectCommand(args, { json = false } = {}) {
  const urlValue = args._[1] || args.url;
  if (!urlValue) throw Object.assign(new Error('请提供服务器 URL：cr connect https://router.example.com'), { code: 'PARSE_ERROR' });
  const baseUrl = normalizeBaseUrl(urlValue);
  const name = args.name || args.profile || profileNameFromUrl(baseUrl);
  const probe = await probeHealth(baseUrl, { timeoutMs: 3000 });
  if (!probe.ok) throw new Error(`服务器不可达：${baseUrl}（${probe.error || '连接失败'}）`);
  saveRemoteProfile(name, baseUrl, { makeCurrent: true, displayName: args.name });
  if (json) {
    printJson(success(name, { profile: name, baseUrl, version: probe.version, instance: probe.instance }));
    return 0;
  }
  console.log(green(`已保存并切换到 profile：${name}`));
  console.log(`地址：${baseUrl}`);
  if (/^http:/i.test(baseUrl) && !isLoopbackBase(baseUrl)) {
    console.log(yellow('警告：远程 HTTP 连接不会加密密码或会话 Cookie，生产环境请使用 HTTPS。'));
  }
  if (probe.instance) {
    console.log(`实例：${probe.instance.edition || '未知'} · ${probe.instance.runtime || '未知'}`);
    const methods = probe.instance.auth && Array.isArray(probe.instance.auth.methods) ? probe.instance.auth.methods : [];
    if (methods.length) console.log(`认证：${methods.join(', ')}`);
  }
  console.log(dim('下一步：cr login'));
  return 0;
}

function profilesCommand(args, { json = false } = {}) {
  const cfg = loadConfig();
  const rows = Object.entries(cfg.profiles).map(([name, profile]) => {
    const session = getSession(name);
    return {
      name,
      current: name === cfg.currentProfile,
      type: profile.type,
      url: profile.baseUrl,
      loggedIn: Boolean(session && (session.apiKey || session.oauthAccessToken || (session.cookieJar && session.cookieJar.length))),
      authType: session ? session.authType : null,
      username: session ? session.username : '',
    };
  });
  if (json) { printJson(success(cfg.currentProfile, { profiles: rows, currentProfile: cfg.currentProfile, configPath: require('../config').configPath() })); return 0; }
  if (!rows.length) { console.log('尚无 profile。执行 cr connect <URL> 或 cr login 创建。'); return 0; }
  console.log(bold('CrewRouter profiles'));
  for (const row of rows) {
    const mark = row.current ? '›' : ' ';
    const login = row.loggedIn ? green('已登录') : dim('未登录');
    console.log(`${mark} ${row.name} · ${row.type === 'local' ? '本机' : '远程'} · ${row.url} · ${login}${row.username ? ` · ${row.username}` : ''}`);
  }
  return 0;
}

function useCommand(args, { json = false } = {}) {
  const name = args._[1] || args.name;
  if (!name) throw Object.assign(new Error('请提供 profile 名称：cr use <name>'), { code: 'PARSE_ERROR' });
  const cfg = setActiveProfile(name);
  if (json) { printJson(success(name, { currentProfile: cfg.currentProfile, profile: cfg.profiles[name] })); return 0; }
  console.log(green(`已切换到 profile：${name}`));
  console.log(`${cfg.profiles[name].baseUrl}`);
  return 0;
}


module.exports = {
  loginCommand,
  loginDeviceCode,
  logoutCommand,
  connectCommand,
  profilesCommand,
  useCommand,
};
