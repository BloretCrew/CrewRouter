'use strict';

const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { ACTIONS, logAction } = require('../utils/audit-log');
const {
  SCOPE_CONNECTOR_MANAGE,
  describeMethods,
  loadSecurityUser,
  getSudoState,
  grantSudo,
  clearSudo,
  saveSession,
  verifyTotpFactor,
  passkeyOptions,
  verifyPasskeyFactor,
} = require('../utils/step-up');

function actorType(req) {
  if (req.authActor?.type) return req.authActor.type;
  return req.session?.user ? 'session' : null;
}

function userIdOf(req) {
  return Number(req.session?.user?.id || 0);
}

function fail(res, result) {
  if (result.retryAfterMs) res.setHeader('Retry-After', Math.ceil(result.retryAfterMs / 1000));
  return res.status(result.status || 400).json({ error: result.error, code: result.code });
}

function audit(req, action, description, details) {
  const user = req.session?.user || {};
  logAction({
    userId: user.id || null,
    username: user.username || req.ip,
    isAdmin: !!user.isAdmin,
    action,
    resourceType: 'security',
    description,
    details,
    ip: req.ip,
    userAgent: req.get('user-agent'),
    status: 200,
  }).catch(() => {});
}

function requireSession(req, res) {
  if (actorType(req) !== 'session' || !userIdOf(req)) {
    res.status(403).json({ error: '该操作需要在浏览器会话中完成二次验证', code: 'sudo_session_required' });
    return false;
  }
  return true;
}

router.get('/step-up/methods', requireAuth, async (req, res) => {
  if (!requireSession(req, res)) return;
  try {
    const user = await loadSecurityUser(userIdOf(req));
    if (!user) return res.status(401).json({ error: '请先登录', code: 'login_required' });
    const scope = String(req.query.scope || SCOPE_CONNECTOR_MANAGE);
    return res.json({ scope, ...describeMethods(user), sudo: getSudoState(req, user, Date.now(), scope) });
  } catch (error) {
    return res.status(500).json({ error: '读取二次验证方式失败' });
  }
});

router.post('/step-up/passkey/options', requireAuth, async (req, res) => {
  if (!requireSession(req, res)) return;
  try {
    const user = await loadSecurityUser(userIdOf(req));
    if (!user) return res.status(401).json({ error: '请先登录', code: 'login_required' });
    const result = await passkeyOptions(req, user);
    if (!result.ok) return fail(res, result);
    return res.json(result.options);
  } catch (error) {
    return res.status(500).json({ error: '获取通行密钥选项失败' });
  }
});

router.post('/step-up', requireAuth, async (req, res) => {
  if (!requireSession(req, res)) return;
  try {
    const user = await loadSecurityUser(userIdOf(req));
    if (!user) return res.status(401).json({ error: '请先登录', code: 'login_required' });
    const { method, totp, passkey, challenge } = req.body || {};
    const scope = String(req.body?.scope || SCOPE_CONNECTOR_MANAGE);
    const usePasskey = method === 'passkey' || (!method && passkey);
    const result = usePasskey
      ? await verifyPasskeyFactor(req, user, passkey, challenge)
      : await verifyTotpFactor(user, totp, scope);
    if (!result.ok) return fail(res, result);
    const sudo = grantSudo(req, user, result.method, scope);
    await saveSession(req);
    audit(req, ACTIONS.SECURITY_SUDO_GRANT, '完成二次验证并获得 sudo 授权', {
      method: result.method,
      scope,
      expiresAt: new Date(sudo.expiresAt).toISOString(),
    });
    return res.json({ success: true, method: result.method, scope, sudo });
  } catch (error) {
    return res.status(500).json({ error: '二次验证失败，请稍后重试' });
  }
});

router.get('/sudo', requireAuth, async (req, res) => {
  if (!requireSession(req, res)) return;
  try {
    const user = await loadSecurityUser(userIdOf(req));
    if (!user) return res.status(401).json({ error: '请先登录', code: 'login_required' });
    return res.json({ sudo: getSudoState(req, user, Date.now(), String(req.query.scope || SCOPE_CONNECTOR_MANAGE)) });
  } catch (error) {
    return res.status(500).json({ error: '读取 sudo 状态失败' });
  }
});

router.delete('/sudo', requireAuth, async (req, res) => {
  if (!requireSession(req, res)) return;
  const hadSudo = Boolean(req.session?.sudo);
  clearSudo(req);
  await saveSession(req);
  if (hadSudo) audit(req, ACTIONS.SECURITY_SUDO_REVOKE, '手动退出 sudo 模式', {});
  return res.json({ success: true, sudo: { active: false } });
});

module.exports = router;
