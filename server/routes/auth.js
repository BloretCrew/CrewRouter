const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const Logger = require('../logger');
const { ACTIONS, logAction } = require('../utils/audit-log');
const { reportLoginEvent, reportLogoutEvent } = require('../utils/login-reporter');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { suspensionState } = require('../utils/policy/suspension');
const { evaluateLoginPolicy } = require('../utils/policy/login-policy');
const { recordLoginEvent } = require('../utils/policy/login-events');
const { applyEmbeddedSessionCookie, clearSessionCookies } = require('../middleware/session-cookie');
const { issueSession } = require('../services/account/session');
const { verifyPassword, hashPassword, needsRehash } = require('../services/account/password');
const { getAuthProviders } = require('../services/account/config');
const { resolveSignupPolicy, providerAvailable } = require('../services/account/signup-policy');
const { provisionAccount } = require('../services/account/provision');
const { validateInvite, consumeInvite, inviteMatches } = require('../services/account/invite');

const loginRateLimits = new Map();
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const TWO_FACTOR_TTL_MS = 5 * 60 * 1000;

function consumeLoginAttempt(key) {
  const now = Date.now();
  const current = loginRateLimits.get(key);
  if (!current || now - current.startedAt >= LOGIN_WINDOW_MS) {
    loginRateLimits.set(key, { startedAt: now, count: 1 });
    return true;
  }
  if (current.count >= LOGIN_LIMIT) return false;
  current.count += 1;
  return true;
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    if (typeof req.session.regenerate !== 'function') return resolve();
    req.session.regenerate(err => err ? reject(err) : resolve());
  });
}

function discardFailedLoginSession(req, respond) {
  const failedSession = req.session;
  // Explicit save failures can otherwise be retried implicitly by express-session
  // when the error response ends, persisting a login that was reported as failed.
  delete req.session;
  if (!failedSession) return respond();
  delete failedSession.user;
  delete failedSession.pendingTwoFactor;
  if (typeof failedSession.destroy !== 'function') return respond();

  let finished = false;
  const done = (error) => {
    if (finished) return;
    finished = true;
    if (error) Logger.warn(`[登录] 失败会话销毁失败: ${error.code || error.name || 'unknown'}`);
    respond();
  };
  try { failedSession.destroy(done); } catch (error) { done(error); }
}

let loginRateLimitCleanupTimer = null;
function startMaintenanceTimers() {
  if (loginRateLimitCleanupTimer) return;
  loginRateLimitCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, item] of loginRateLimits) {
      if (now - item.startedAt >= LOGIN_WINDOW_MS) loginRateLimits.delete(key);
    }
  }, LOGIN_WINDOW_MS);
  loginRateLimitCleanupTimer.unref?.();
}
startMaintenanceTimers();

// 密码注册/设置/修改路径只更新 password_hash，不写入 users.email；邮箱写入由用户设置、管理员和第三方注册路径处理。
// 邮箱格式验证
function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// 登录页按账号系统模式读取展示配置：auth_providers 优先，authMode 仅作兼容字段。
router.get('/status', async (req, res) => {
  try {
    const { metadata } = require('../utils/instance-edition');
    const { getAuthMode } = require('../utils/auth-mode');
    const runtime = process.env.CR_RUNTIME || 'server';
    const mode = runtime === 'desktop-local' ? 'passport' : await getAuthMode();
    const { isFeishuLoginAvailable } = require('../utils/feishu-config');
    const { getClaudeLoginConfig } = require('../utils/claude-login-config');
    const config = require('../config-loader');
    const { hasPassportCredentials } = require('../utils/passport-credentials');
    const edition = await loadPersistedEdition(pool) || config.edition || 'personal';
    const instance = metadata(edition, { runtime, authMode: mode });
    const providerConfig = await getAuthProviders(pool);

    const feishuConfigured = await isFeishuLoginAvailable().catch(() => false);
    const passportConfigured = hasPassportCredentials(config.passport);
    const githubConfigured = await Promise.resolve()
      .then(async () => { const s = await require('../utils/github-login-config').getGithubLoginConfig(pool); return Boolean(s.clientId && s.clientSecret && s.redirectUri); })
      .catch(() => false);
    const claudeConfigured = await getClaudeLoginConfig(pool)
      .then(stored => Boolean(stored.clientId && stored.clientSecret && stored.redirectUri))
      .catch(() => false);
    const googleConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/google-login-config'); return m.isConfigured(await m.getGoogleLoginConfig(pool)); })
      .catch(() => false);
    const appleConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/apple-login-config'); return m.isConfigured(await m.getAppleLoginConfig(pool)); })
      .catch(() => false);
    const xConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/x-login-config'); return m.isConfigured(await m.getXLoginConfig(pool)); })
      .catch(() => false);
    const openaiConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/openai-login-config'); return m.isConfigured(await m.getOpenAILoginConfig(pool)); })
      .catch(() => false);
    const linuxdoConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/linuxdo-login-config'); return m.isConfigured(await m.getLinuxDoLoginConfig(pool)); })
      .catch(() => false);
    const discordConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/discord-login-config'); return m.isConfigured(await m.getDiscordLoginConfig(pool)); })
      .catch(() => false);
    const microsoftConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/microsoft-login-config'); return m.isConfigured(await m.getMicrosoftLoginConfig(pool)); })
      .catch(() => false);
    const qqConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/qq-login-config'); return m.isConfigured(await m.getQQLoginConfig(pool)); })
      .catch(() => false);
    const wechatConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/wechat-login-config'); return m.isConfigured(await m.getWeChatLoginConfig(pool)); })
      .catch(() => false);
    const dingtalkConfigured = await Promise.resolve()
      .then(async () => { const m = require('../utils/dingtalk-login-config'); return m.isConfigured(await m.getDingTalkLoginConfig(pool)); })
      .catch(() => false);
    const configuredById = {
      password: true, feishu: feishuConfigured, passport: passportConfigured,
      github: githubConfigured, claude: claudeConfigured, google: googleConfigured,
      apple: appleConfigured, x: xConfigured, openai: openaiConfigured,
      linuxdo: linuxdoConfigured, discord: discordConfigured, microsoft: microsoftConfigured,
      qq: qqConfigured, wechat: wechatConfigured, dingtalk: dingtalkConfigured,
    };

    const providers = {};
    const methods = [];
    for (const id of ['password', 'feishu', 'passport', 'github', 'claude', 'google', 'apple', 'x', 'openai', 'linuxdo', 'discord', 'microsoft', 'qq', 'wechat', 'dingtalk']) {
      const policy = resolveSignupPolicy(providerConfig, id);
      const available = providerAvailable(id, { edition, runtime, authMode: mode });
      const enabled = available && policy.enabled;
      const configured = configuredById[id] !== false;
      if (enabled) methods.push(id);
      providers[id] = {
        enabled,
        available,
        configured,
        usable: enabled && configured,
        signup: policy.effectiveSignup,
        ...(id === 'github' ? { requireVerifiedEmail: policy.requireVerifiedEmail, allowedOrganizations: policy.allowedOrganizations } : {}),
        ...(id === 'claude' ? { requireVerifiedEmail: policy.requireVerifiedEmail } : {}),
        ...(id === 'google' || id === 'apple' || id === 'openai' || id === 'discord' || id === 'microsoft' ? { requireVerifiedEmail: policy.requireVerifiedEmail } : {}),
        ...(id === 'x' || id === 'linuxdo' || id === 'qq' || id === 'wechat' || id === 'dingtalk' ? { requireVerifiedEmail: false } : {}),
      };
    }
    const passkey = {
      enabled: providerAvailable('passkey', { edition, runtime, authMode: mode }),
    };

    const passportEnabled = providers.passport.available;
    const configuredPassport = passportEnabled && passportConfigured;
    const localPassport = runtime === 'desktop-local'
      ? { passportOrigin: new URL(config.passport?.baseUrl || 'https://passport.bloret.net').origin }
      : {};
    res.json({
      // 兼容旧控制台：auth.methods 始终反映当前真正启用的登录方式。
      auth: { ...instance.auth, methods: methods.length ? methods : instance.auth.methods },
      authMode: mode,
      providers,
      pluginProviders: require('../utils/plugin-auth').listProviders(),
      passkey,
      ...localPassport,
      passportConfigured: configuredPassport,
      ...(passportEnabled && !configuredPassport ? { passportConfigurationError: 'PASSPORT_NOT_CONFIGURED' } : {}),
      feishuEnabled: providers.feishu.enabled,
    });
  } catch (error) { res.status(503).json({ error: '认证状态暂不可用' }); }
});

// 登录
router.post('/login', async (req, res) => {
  const htmlLogin = req.query.format === 'html' && req.accepts('html');
  const reply = (status, payload) => {
    if (htmlLogin) {
      const target = status >= 400 ? `/?error=login_failed&message=${encodeURIComponent(payload.error || '登录失败')}` : '/console';
      return res.redirect(target);
    }
    return res.status(status).json(payload);
  };
  let loginSessionCreated = false;
  try {
    const { metadata } = require('../utils/instance-edition');
    const edition = await loadPersistedEdition(pool) || require('../config-loader').edition || 'personal';
    if (metadata(edition, { runtime: process.env.CR_RUNTIME || 'server', authMode: await require('../utils/auth-mode').getAuthMode() }).auth.methods.includes('password') === false) {
      return reply(403, { error: '当前实例不支持密码登录', type: 'auth_method_disabled' });
    }
    const { login, email, password } = req.body;
    const loginValue = login || email;

    if (!loginValue || !password) {
      return reply(400, { error: '请提供用户名或邮箱和密码' });
    }

    const rateKey = `${req.ip || 'unknown'}:${String(loginValue).toLowerCase().trim()}`;
    if (!consumeLoginAttempt(rateKey)) {
      return reply(429, { error: '登录尝试过于频繁，请稍后再试' });
    }

    // 统一转小写，不区分大小写
    const normalized = loginValue.toLowerCase().trim();
    const isEmail = isValidEmail(normalized);

    // 查找用户：邮箱匹配或用户名匹配
    const result = await pool.query(
      "SELECT * FROM users WHERE deleted_at IS NULL AND (LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1))",
      [normalized]
    );
    if (result.rows.length === 0) {
      return reply(401, { error: '用户名/邮箱或密码错误' });
    }

    const user = result.rows[0];

    // 检查密码是否存在（兼容旧用户，init-db会自动设置默认密码）
    if (!user.password_hash) {
      return reply(401, { error: '该账号尚未设置密码，请联系管理员' });
    }

    // 验证密码
    const isMatch = await verifyPassword(password, user.password_hash);
    if (!isMatch) {
      recordLoginEvent({ userId: user.id, method: 'password', success: false, ip: req.ip, userAgent: req.headers['user-agent'], reason: 'bad_password' });
      return reply(401, { error: '用户名/邮箱或密码错误' });
    }
    if (needsRehash(user.password_hash)) {
      try {
        const upgraded = await hashPassword(password);
        await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3', [upgraded, user.id, user.password_hash]);
      } catch (error) {
        Logger.warn(`[登录] 密码哈希升级跳过: ${error.message}`);
      }
    }

    // 登录成功后清除该账号/IP 的失败计数
    loginRateLimits.delete(rateKey);

    // 登录期策略：在发放会话前检查 IP/时间/登录方式/MFA/失败次数等
    const policyDecision = await evaluateLoginPolicy({
      userId: user.id,
      method: user.two_factor_enabled ? 'password+2fa' : 'password',
      mfa: user.two_factor_enabled === true,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    }).catch(() => ({ allowed: true }));
    if (!policyDecision.allowed) {
      recordLoginEvent({ userId: user.id, method: 'password', success: false, ip: req.ip, userAgent: req.headers['user-agent'], reason: policyDecision.code || 'policy_blocked' });
      return reply(403, {
        error: policyDecision.message || '登录被团队策略拦截',
        type: 'policy_login_blocked',
        code: policyDecision.code || 'policy_login_blocked',
        policy: policyDecision.policy || null,
      });
    }

    // 检查是否启用了 2FA
    if (user.two_factor_enabled) {
      // 密码验证结果只能由当前浏览器会话短时使用，不能把 userId 当成凭证。
      await regenerateSession(req);
      loginSessionCreated = true;
      applyEmbeddedSessionCookie(req);
      req.session.pendingTwoFactor = {
        userId: user.id,
        expiresAt: Date.now() + TWO_FACTOR_TTL_MS,
        attempts: 0,
      };
      return req.session.save(err => {
        if (err) return discardFailedLoginSession(req, () => reply(503, { error: '验证状态保存失败，请重新登录' }));
        return reply(200, {
          require2FA: true,
          userId: user.id,
          message: '需要进行 2FA 验证',
        });
      });
    }

    // 设置会话
    await issueSession(req, user, { publicDevice: req.body?.publicDevice === true });
    applyEmbeddedSessionCookie(req);
    loginSessionCreated = true;

    Logger.info(`[登录] 用户登录: ${email}`);

    // 异步检查异常登录（不阻塞登录流程）
    const { checkAbnormalLogin } = require('../utils/balance-alert');
    const loginIp = req.ip || req.connection?.remoteAddress || 'unknown';
    const userAgent = req.headers['user-agent'] || 'unknown';
    checkAbnormalLogin(user.id, loginIp, userAgent).catch(err => {
      Logger.warn(`[登录] 异常登录检查失败: ${err.message}`);
    });

    req.session.save((err) => {
      if (err) {
        Logger.error('[登录] Session保存失败:', err);
        return discardFailedLoginSession(req, () => reply(500, { error: '登录失败，请稍后重试' }));
      }
      logAction({
        userId: user.id,
        username: user.username,
        isAdmin: !!user.is_admin,
        action: ACTIONS.AUTH_LOGIN,
        resourceType: 'auth',
        description: `用户登录`,
        details: { method: 'password' },
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        status: 200,
      });
      // 登录状态上报（fire-and-forget，不阻塞响应）
      reportLoginEvent(req);
      recordLoginEvent({ userId: user.id, method: 'password', success: true, ip: req.ip, userAgent: req.headers['user-agent'], mfa: false });
      reply(200, req.session.user);
    });
  } catch (error) {
    if (error?.pluginAuth) return reply(error.status || 403, { error: error.message, type: 'permission_error', code: error.code || 'plugin_auth_blocked' });
    Logger.error('[登录] 错误:', error);
    if (loginSessionCreated) return discardFailedLoginSession(req, () => reply(500, { error: '登录失败，请稍后重试' }));
    reply(500, { error: '登录失败，请稍后重试' });
  }
});

// 2FA 登录验证
router.post('/login/2fa', async (req, res) => {
  if (process.env.CR_RUNTIME === 'desktop-local') return res.status(403).json({ error: 'Local 实例仅支持 PassPort 登录' });
  let loginSessionCreated = false;
  try {
    const { userId, code } = req.body;

    if (!userId || !code) {
      return res.status(400).json({ error: '缺少必要参数' });
    }
    const pending = req.session?.pendingTwoFactor;
    if (!pending || String(pending.userId) !== String(userId)
        || pending.expiresAt <= Date.now() || pending.attempts >= LOGIN_LIMIT) {
      if (req.session) delete req.session.pendingTwoFactor;
      return res.status(401).json({ error: '请先验证密码并重新登录', type: 'password_verification_required' });
    }
    if (!/^\d{6}$/.test(String(code))) {
      return res.status(400).json({ error: '请输入6位验证码' });
    }
    pending.attempts += 1;
    if (!consumeLoginAttempt(`${req.ip || 'unknown'}:2fa:${userId}`)) {
      return res.status(429).json({ error: '验证尝试过于频繁，请稍后再试' });
    }

    // 查找用户
    const result = await pool.query(
      'SELECT * FROM users WHERE id = $1 AND two_factor_enabled = TRUE AND deleted_at IS NULL',
      [userId]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: '无效的验证请求' });
    }

    const user = result.rows[0];

    // 验证 TOTP（加密存储与历史明文均由统一解析器处理）
    const speakeasy = require('speakeasy');
    const secret = require('../utils/totp-secret').parseTotpSecret(user.totp_secret);
    if (!secret?.base32) {
      return res.status(400).json({ error: '用户 2FA 配置异常' });
    }

    const verified = speakeasy.totp.verify({
      secret: secret.base32,
      encoding: 'base32',
      token: String(code).replace(/\s/g, ''),
      window: 1
    });

    if (!verified) {
      return res.status(401).json({ error: '验证码错误' });
    }

    // 2FA 成功后清除该 IP/用户的失败计数。
    loginRateLimits.delete(`${req.ip || 'unknown'}:2fa:${userId}`);

    // 设置会话
    const publicDevice = req.session?.pendingTwoFactor?.publicDevice === true || req.body?.publicDevice === true;
    await issueSession(req, user, { publicDevice });
    applyEmbeddedSessionCookie(req);
    loginSessionCreated = true;
    // 登录时的 2FA 本身就是一次 step-up：在会话内开启 sudo，避免连接器操作再次输入验证码。
    require('../utils/step-up').grantSudo(req, user, 'totp');

    Logger.info(`[登录] 用户 ${user.username} 通过 2FA 验证登录`);
    req.session.save((err) => {
      if (err) {
        Logger.error('[登录] Session保存失败:', err);
        return discardFailedLoginSession(req, () => res.status(500).json({ error: '登录失败，请稍后重试' }));
      }
      logAction({
        userId: user.id,
        username: user.username,
        isAdmin: !!user.is_admin,
        action: ACTIONS.AUTH_LOGIN_2FA,
        resourceType: 'auth',
        description: `用户通过 2FA 登录`,
        details: pending.method === 'passkey'
          ? { method: 'passkey+2fa', credentialIdSha256: pending.credentialIdSha256 }
          : { method: '2fa' },
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        status: 200,
      });
      // 登录状态上报（fire-and-forget，不阻塞响应）
      reportLoginEvent(req);
      recordLoginEvent({
        userId: user.id,
        method: pending.method === 'passkey' ? 'passkey' : 'password+2fa',
        success: true,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        mfa: true,
      });
      res.json(req.session.user);
    });
  } catch (error) {
    if (error?.pluginAuth) return res.status(error.status || 403).json({ error: error.message, type: 'permission_error', code: error.code || 'plugin_auth_blocked' });
    Logger.error('[登录 2FA] 错误:', error);
    if (loginSessionCreated) return discardFailedLoginSession(req, () => res.status(500).json({ error: '验证失败，请稍后重试' }));
    res.status(500).json({ error: '验证失败，请稍后重试' });
  }
});

// 密码账号只允许通过邀请开户；OOBE 首位管理员是安装流程的唯一例外。
router.post('/register', async (req, res) => {
  const runtime = process.env.CR_RUNTIME || 'server';
  try {
    const edition = await loadPersistedEdition(pool) || require('../config-loader').edition || 'personal';
    const authMode = await require('../utils/auth-mode').getAuthMode();
    if (!providerAvailable('password', { edition, runtime, authMode })) {
      return res.status(403).json({ error: '当前实例不支持密码账号', type: 'auth_method_disabled' });
    }
    const policy = resolveSignupPolicy(await getAuthProviders(pool), 'password');
    if (!policy.enabled) {
      return res.status(403).json({ error: '密码注册已关闭', type: 'auth_method_disabled' });
    }
    if (policy.effectiveSignup !== 'invite') {
      return res.status(403).json({ error: '密码账号仅支持邀请注册', type: 'signup_not_allowed' });
    }
    const setup = await pool.query("SELECT 1 FROM settings WHERE key = 'setup_complete' LIMIT 1");
    if (!setup.rows.length) {
      return res.status(403).json({ error: '实例尚未初始化', type: 'setup_required' });
    }

    const token = typeof req.body?.invite === 'string' ? req.body.invite.trim() : '';
    if (!token) return res.status(400).json({ error: '缺少邀请链接', type: 'invite_required' });
    if (!consumeLoginAttempt(`register:${req.ip || 'unknown'}`)) {
      return res.status(429).json({ error: '尝试过于频繁，请稍后再试' });
    }

    const password = String(req.body?.password || '');
    if (password.length < 6) return res.status(400).json({ error: '密码长度至少6位' });
    const requestedEmail = req.body?.email == null ? '' : String(req.body.email).trim().toLowerCase();
    if (requestedEmail && !isValidEmail(requestedEmail)) {
      return res.status(400).json({ error: '邮箱格式不正确' });
    }
    const requestedUsername = String(req.body?.username || '').trim();
    if (requestedUsername && !/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(requestedUsername)) {
      return res.status(400).json({ error: '用户名需为 3-64 位字母、数字、点、下划线或连字符' });
    }
    const passwordHash = await hashPassword(password);

    const client = await pool.connect();
    let createdUser = null;
    let accountEmail = '';
    try {
      await client.query('BEGIN');
      const invite = await validateInvite(token, client);
      if (!invite) {
        const error = new Error('邀请链接无效、已过期或已用尽');
        error.status = 403; error.code = 'invalid_invite';
        throw error;
      }
      const email = requestedEmail || (invite.email ? String(invite.email).trim().toLowerCase() : '');
      if (!email || !isValidEmail(email)) {
        const error = new Error('请提供有效的邮箱');
        error.status = 400; error.code = 'email_required';
        throw error;
      }
      if (!inviteMatches(invite, { provider: 'password', email })) {
        const error = new Error('邀请不适用于该登录方式或邮箱');
        error.status = 403; error.code = 'invite_mismatch';
        throw error;
      }
      accountEmail = email;
      let username = requestedUsername || email.split('@')[0].replace(/[^A-Za-z0-9._-]/g, '');
      if (username.length < 3) username = `user${Date.now().toString(36)}`;
      username = username.slice(0, 64);

      const existing = await client.query(
        'SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) OR (email IS NOT NULL AND LOWER(email) = LOWER($2)) LIMIT 1',
        [username, email]
      );
      if (existing.rows.length) {
        const error = new Error('用户名或邮箱已被使用');
        error.status = 409; error.code = 'username_or_email_taken';
        throw error;
      }

      const provisioned = await provisionAccount(client, {
        provider: 'password',
        username,
        email,
        passwordHash,
        emailVerified: true,
        invite,
        role: invite.role || 'member',
      });
      const consumed = await consumeInvite(invite, provisioned.user.id, client);
      if (!consumed) {
        const error = new Error('邀请链接已被使用');
        error.status = 409; error.code = 'invite_exhausted';
        throw error;
      }
      await client.query('COMMIT');
      createdUser = provisioned.user;
      createdUser.team_id = provisioned.teamId;
      createdUser.team_role = provisioned.role;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error?.code === '23505') {
        return res.status(409).json({ error: '用户名或邮箱已被使用', code: 'username_or_email_taken' });
      }
      throw error;
    } finally {
      client.release();
    }

    await issueSession(req, createdUser, {
      extras: { method: 'password', teamId: createdUser.team_id ?? null, teamRole: createdUser.team_role ?? null },
      publicDevice: req.body?.publicDevice === true,
    });
    applyEmbeddedSessionCookie(req);
    return req.session.save((err) => {
      if (err) {
        Logger.error('[注册] Session 保存失败:', err);
        return discardFailedLoginSession(req, () => res.status(500).json({ error: '注册成功，但登录状态保存失败，请重新登录', code: 'session_save_failed' }));
      }
      Logger.info(`[注册] 邀请开户成功: ${accountEmail}`);
      logAction({
        userId: createdUser.id,
        username: createdUser.username,
        isAdmin: createdUser.is_admin === true,
        action: ACTIONS.AUTH_REGISTER,
        resourceType: 'auth',
        description: '通过邀请创建密码账号',
        details: { provider: 'password', teamId: createdUser.team_id ?? null, role: createdUser.team_role ?? null },
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        status: 200,
      });
      res.json(req.session.user);
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    Logger.error('[注册] 错误:', error);
    res.status(500).json({ error: '注册失败，请稍后重试' });
  }
});

// 登出
router.get('/logout', (req, res) => {
  if (process.env.CR_RUNTIME === 'desktop-local') require('../utils/local-passport').cancelSession(req, require('../config-loader').app.sessionSecret);
  const user = req.session.user;
  if (user) {
    logAction({
      userId: user.id,
      username: user.username,
      isAdmin: user.isAdmin === true,
      action: ACTIONS.AUTH_LOGOUT,
      resourceType: 'auth',
      description: `用户登出`,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 200,
    });
    // 登出状态上报（fire-and-forget）
    reportLogoutEvent(req);
  }
  req.session.destroy((err) => {
    if (err) {
      Logger.error('[登出] 错误:', err);
    }
    clearSessionCookies(res);
    res.redirect('/');
  });
});

function isPasswordMissing(passwordHash) {
  return passwordHash == null || passwordHash === '';
}

// 获取当前用户信息
router.get('/me', async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: '未登录' });
  }
  try {
    const result = await pool.query(
      `SELECT password_hash, is_admin, suspended_at, suspended_until, suspended_reason, suspended_scope,
              policy_bypass, policy_bypass_until, api_signature_enabled, api_signature_template,
              cloud_agent_enabled, cloud_agent_mode
         FROM users WHERE id = $1`,
      [req.session.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: '未登录' });
    }
    const row = result.rows[0];
    // 每次请求都从数据库刷新管理员身份，避免会话中缓存旧角色。
    req.session.user.isAdmin = row.is_admin === true;
    const { resolveProviderManagerAccess } = require('../middleware/auth');
    const providerAccess = await resolveProviderManagerAccess(req.session.user.isAdmin);
    const needsPasswordSetup = process.env.CR_RUNTIME === 'desktop-local'
      ? false
      : isPasswordMissing(row.password_hash);
    // 同步 session 标记
    if (req.session.user.needsPasswordSetup !== needsPasswordSetup) {
      req.session.user.needsPasswordSetup = needsPasswordSetup;
    }
    const suspended = suspensionState(row);
    res.json({
      ...req.session.user,
      // 兼容旧控制台一个版本；签名设置的权威值始终来自数据库。
      api_signature_enabled: row.api_signature_enabled === true,
      api_signature_template: typeof row.api_signature_template === 'string' ? row.api_signature_template.trim() : '',
      needsPasswordSetup,
      suspended: suspended.suspended,
      suspended_until: suspended.until ? suspended.until.toISOString() : null,
      suspended_reason: suspended.reason || '',
      suspended_scope: suspended.scope || 'all',
      policy_bypass: row.policy_bypass === true,
      policy_bypass_until: row.policy_bypass_until ? new Date(row.policy_bypass_until).toISOString() : null,
      // 云端 Agent 授权：管理员开通后控制台才允许展示云端 Agent 入口。
      cloudAgentEnabled: row.cloud_agent_enabled === true,
      cloudAgentMode: row.cloud_agent_mode === 'sandbox' ? 'sandbox' : 'light',
      // 系统供应商管理能力（Team 管理员或 personal/desktop-local provider manager）
      providerManager: providerAccess.providerManager === true,
    });
  } catch (error) {
    Logger.error('[me] 错误:', error);
    res.json({ ...req.session.user, needsPasswordSetup: !!req.session.user.needsPasswordSetup, providerManager: false });
  }
});

/**
 * 首次设置密码（仅当账号尚无 password_hash，例如飞书注册用户）
 */
router.post('/set-password', async (req, res) => {
  try {
    if (!req.session.user) {
      return res.status(401).json({ error: '请先登录' });
    }

    const { password, confirmPassword } = req.body || {};
    if (!password || !confirmPassword) {
      return res.status(400).json({ error: '请填写密码并确认' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: '密码长度至少6位' });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ error: '两次输入的密码不一致' });
    }

    const result = await pool.query('SELECT id, password_hash, email, username FROM users WHERE id = $1', [
      req.session.user.id,
    ]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: '用户不存在' });
    }

    const user = result.rows[0];
    if (!isPasswordMissing(user.password_hash)) {
      return res.status(400).json({ error: '密码已设置，请使用「修改密码」' });
    }

    const passwordHash = await hashPassword(password);
    const updateResult = await pool.query(
      'UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND password_hash IS NOT DISTINCT FROM $3',
      [passwordHash, user.id, user.password_hash]
    );
    if (updateResult.rowCount !== 1) {
      return res.status(409).json({ error: '凭证已更改，请重新验证后重试', code: 'credential_changed' });
    }
    const stepUp = require('../utils/step-up');
    await stepUp.bumpSecurityEpoch(user.id);
    stepUp.clearSudo(req);

    req.session.user.needsPasswordSetup = false;
    Logger.info(`[设置密码] 用户 ${user.username || user.email} 完成首次密码设置`);

    logAction({
      userId: user.id,
      username: user.username,
      isAdmin: req.session?.user?.isAdmin === true,
      action: ACTIONS.AUTH_SET_PASSWORD,
      resourceType: 'auth',
      description: `首次设置密码`,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 200,
    });

    req.session.save((err) => {
      if (err) {
        Logger.error('[设置密码] Session 保存失败:', err);
        // 密码已写入，仍返回成功
      }
      res.json({ success: true, message: '密码设置成功' });
    });
  } catch (error) {
    Logger.error('[设置密码] 错误:', error);
    res.status(500).json({ error: '设置密码失败，请稍后重试' });
  }
});

// 修改密码
router.post('/change-password', async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;

    if (!req.session.user) {
      return res.status(401).json({ error: '请先登录' });
    }

    if (!newPassword) {
      return res.status(400).json({ error: '请提供新密码' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: '新密码长度至少6位' });
    }

    // 获取用户信息
    const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.session.user.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: '用户不存在' });
    }

    const user = result.rows[0];

    // 尚无密码：允许直接设置（兼容控制台设置页）
    if (!user.password_hash) {
      const newPasswordHash = await hashPassword(newPassword);
      const updateResult = await pool.query(
        'UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND password_hash IS NOT DISTINCT FROM $3',
        [newPasswordHash, user.id, user.password_hash]
      );
      if (updateResult.rowCount !== 1) {
        return res.status(409).json({ error: '凭证已更改，请重新验证后重试', code: 'credential_changed' });
      }
      const stepUp = require('../utils/step-up');
      await stepUp.bumpSecurityEpoch(user.id);
      stepUp.clearSudo(req);
      req.session.user.needsPasswordSetup = false;
      Logger.info(`[修改密码] 用户 ${req.session.user.email} 首次设置密码`);
      return res.json({ message: '密码设置成功', success: true });
    }

    if (!oldPassword) {
      return res.status(400).json({ error: '请提供旧密码和新密码' });
    }

    const isMatch = await verifyPassword(oldPassword, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: '旧密码错误' });
    }

    // 更新密码
    const newPasswordHash = await hashPassword(newPassword);
    const updateResult = await pool.query(
      'UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND password_hash IS NOT DISTINCT FROM $3',
      [newPasswordHash, user.id, user.password_hash]
    );
    if (updateResult.rowCount !== 1) {
      return res.status(409).json({ error: '凭证已更改，请重新验证后重试', code: 'credential_changed' });
    }
    const stepUp = require('../utils/step-up');
    await stepUp.bumpSecurityEpoch(user.id);
    stepUp.clearSudo(req);

    Logger.info(`[修改密码] 用户 ${req.session.user.email} 修改了密码`);
    logAction({
      userId: req.session.user.id,
      username: req.session.user.username,
      isAdmin: req.session.user.isAdmin === true,
      action: ACTIONS.AUTH_CHANGE_PASSWORD,
      resourceType: 'auth',
      description: `修改密码`,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      status: 200,
    });
    res.json({ message: '密码修改成功' });
  } catch (error) {
    Logger.error('[修改密码] 错误:', error);
    res.status(500).json({ error: '修改密码失败，请稍后重试' });
  }
});

module.exports = router;
module.exports.stopMaintenanceTimers = () => {
  if (loginRateLimitCleanupTimer) clearInterval(loginRateLimitCleanupTimer);
  loginRateLimitCleanupTimer = null;
};
module.exports.startMaintenanceTimers = startMaintenanceTimers;
