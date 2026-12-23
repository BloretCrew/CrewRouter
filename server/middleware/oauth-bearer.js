/**
 * OAuth Bearer 鉴权中间件（双鉴权入口）
 *
 * Authorization: Bearer crh_... → 走自有 oauth_tokens 校验（sha256 哈希比对、
 *   kind=access、未吊销未过期），由普通 Key 鉴权流程加载绑定的所有人及策略
 *   （不缓存 OAuth 凭据，另附 viaOAuth/oauthScope 标记）。
 * 其他凭证（cr-sk-... 等）→ 原样回落已导出的 api.js validateApiKey，老路径零影响。
 */

const crypto = require('crypto');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { ensureOAuthTables } = require('../routes/oauth');
const { matchPermission } = require('../utils/api-key-permissions');

function sha256Hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/** 按 OAuth token 所调用的端点族确定必需 scope */
function requiredScope(req) {
  const base = req.baseUrl || '';
  const url = req.originalUrl || req.url || '';
  if (base.includes('client-events') || url.startsWith('/api/client-events')) return 'events:report';
  // 网关端点（/v1/* 及同路由表的 /api/chat|models|messages|responses）一律要求 gateway:invoke
  return 'gateway:invoke';
}

async function oauthBearer(req, res, next) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith(`Bearer crh_`)) {
    // 惰性解引用：本模块与 routes/api.js 存在加载环（api.js 挂载点引用了本模块），
    // 请求期再取 validateApiKey 可避开循环初始化拿到 undefined
    const { validateApiKey } = require('../routes/api');
    return validateApiKey(req, res, () => enforceKeyPermission(req, res, next));
  }
  return authenticateOAuthAccessToken(req, res, next);
}

function enforceKeyPermission(req, res, next) {
  let pathname = String(req.originalUrl || req.url || req.path || '/');
  try { pathname = new URL(pathname, 'http://local').pathname; } catch { /* keep original */ }
  const permission = matchPermission(req.method, pathname);
  // Gateway routes are all mapped; an unmapped gateway route should not silently
  // bypass an explicitly configured key permission.
  if (!permission) return next();
  const granted = Array.isArray(req.apiUser?.permissions) ? req.apiUser.permissions : [];
  if (!granted.includes(permission.id)) {
    const message = `API Key 没有该权限: ${permission.id}`;
    const geminiPath = String(req.baseUrl || '') === '/v1beta'
      || String(req.path || '').startsWith('/interactions')
      || String(req.path || '').startsWith('/models/');
    if (geminiPath) {
      const { googleErrorBody } = require('../utils/google-error');
      return res.status(403).json(googleErrorBody(403, message, { reason: 'PERMISSION_DENIED' }));
    }
    if (String(req.path || '').includes('/messages')) {
      return res.status(403).json({ type: 'error', error: { type: 'permission_error', message, code: 'permission_denied' } });
    }
    return res.status(403).json({ error: { message, type: 'permission_error', code: 'permission_denied', permission: permission.id } });
  }
  return next();
}

async function loadOAuthToken(token, { accountOnly = false } = {}) {
  await ensureOAuthTables();
  const found = await pool.query(`SELECT * FROM oauth_tokens WHERE token_hash = $1`, [sha256Hex(token)]);
  const row = found.rows[0];
  if (!row || row.kind !== 'access' || row.revoked || !(new Date(row.expires_at).getTime() > Date.now())) return null;
  if (row.authorization_id == null) return accountOnly ? null : { row };
  const account = await pool.query(`SELECT u.*,
      (SELECT role FROM user_teams ut WHERE ut.user_id = u.id AND ut.team_id = u.team_id) AS team_role
    FROM oauth_authorizations a JOIN users u ON u.id = a.user_id
    WHERE a.id = $1 AND a.user_id = $2 AND a.client_id = $3 AND a.revoked_at IS NULL AND u.deleted_at IS NULL`,
  [row.authorization_id, row.user_id, row.client_id]);
  const user = account.rows[0];
  if (!user) return null;
  const client = await require('../utils/oauth-clients').resolveClient(pool, require('../config-loader'), row.client_id);
  if (!client?.enabled) return null;
  const scopes = require('../utils/oauth-scopes').accountScopes(row.scope, user).filter(scope => client.scopes.includes(scope));
  return { row, user, scopes };
}

function touchOAuthToken(row) {
  pool.query(`UPDATE oauth_tokens SET last_used_at = now() WHERE id = $1`, [row.id])
    .catch(err => Logger.warn('[OAuth鉴权] 更新 last_used_at 失败:', err.message));
}

/** 检查 token scope 是否满足当前请求端点（供路由级测试与调用方复用） */
function scopeDecision(scopeValue, req) {
  const required = requiredScope(req);
  const granted = Array.isArray(scopeValue) ? scopeValue : String(scopeValue || '').split(/\s+/);
  return { required, allowed: granted.includes(required) };
}

module.exports = { oauthBearer, loadOAuthToken, touchOAuthToken, requiredScope, scopeDecision };

async function authenticateOAuthAccessToken(req, res, next) {
  const token = req.headers.authorization.slice('Bearer '.length);
  const deny = (status, error, message) => {
    res.set('WWW-Authenticate', `Bearer error="${error}"`);
    return res.status(status).json({ ok: false, code: error, error: message || error });
  };
  try {
    const auth = await loadOAuthToken(token);
    if (!auth) return deny(401, 'invalid_token', 'invalid access token');
    const { row, user, scopes } = auth;
    const decision = scopeDecision(scopes || row.scope, req);
    if (!decision.allowed) {
      return deny(403, 'insufficient_scope', `token missing required scope: ${decision.required}`);
    }
    const required = decision.required;
    const proceed = () => {
      req.apiUser.viaOAuth = true;
      req.apiUser.oauthClientId = row.client_id;
      req.apiUser.oauthScope = row.scope;
      touchOAuthToken(row);
      return next();
    };
    if (user) {
      return await require('../routes/gateway/auth').validateOAuthGateway(req, res, proceed, auth, required);
    }
    const { validateBoundApiKey } = require('../routes/api');
    return await validateBoundApiKey(req, res, proceed, { keyId: row.api_key_id, userId: row.user_id, clientId: row.client_id });
  } catch (err) {
    Logger.error('[OAuth鉴权] 错误:', err.message);
    return deny(503, 'auth_unavailable');
  }
}
