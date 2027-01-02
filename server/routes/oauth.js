/**
 * CrewRouter 自有 OAuth 2.0 授权服务（一期，方案 C）
 *
 * 与 Bloret Passport 无关；SSO 复用控制台自身 session（middleware/auth.js 的 requireAuth）。
 *
 * 端点：
 *  - GET  /oauth/authorize                        授权入口（requireAuth，渲染确认页）
 *  - GET  /oauth/authorize/info                   确认页数据（client 名/scope/用户 API Key 列表）
 *  - POST /oauth/authorize/approve                用户同意/拒绝 → 302 回 loopback（10min 一次性 code）
 *  - POST /oauth/token                            authorization_code + refresh_token + device_code grants
 *  - POST /oauth/device/code                      RFC 8628 设备授权申请
 *  - GET/POST /oauth/device                       用户码确认与授权/拒绝
 *  - GET  /.well-known/oauth-authorization-server RFC 8414 元数据
 *
 * 设计要点：
 *  - PKCE S256 强制，所有 client 不设例外
 *  - 内置客户端沿用任意回环路径；注册客户端按登记的回调地址精确匹配，
 *    回环地址忽略端口（RFC 8252），自定义 scheme 仅限公共客户端
 *  - 公共客户端无 secret；机密客户端支持 client_secret_basic / client_secret_post
 *  - token 库内只存 sha256，原文仅签发响应出现一次
 *  - refresh 轮换 + 重用侦测：旧 refresh 第二次使用 → 吊销同链全部 token
 *    （access 行的 rotated_from 指向同批签发的 refresh 行，使链上遍历可覆盖每代 access）
 *  - 三张表在路由内懒建（参考 client-events.js），不动 init-db.js DDL
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../models/database');
const Logger = require('../logger');
const config = require('../config-loader');
const { requireAuth } = require('../middleware/auth');
const { ensureCsrfToken, csrfProtection } = require('../middleware/csrf');
const oauthClients = require('../utils/oauth-clients');
const ghBindings = require('../utils/github-actions-bindings');
const stepUp = require('../utils/oauth-step-up');
const { accountScopes } = require('../utils/oauth-scopes');
const { consumeRateLimit } = require('../utils/agent-connector-security');
const { issueSession } = require('../services/account/session');
const { issueTicket, consumeTicket } = require('../services/account/desktop-login-ticket');
const asyncRoute = handler => (req, res, next) => handler(req, res, next).catch(next);

const router = express.Router();

// ---------- 常量 ----------
const ACCESS_TTL_SEC = 24 * 3600;          // access 24h
const REFRESH_TTL_SEC = 30 * 24 * 3600;    // refresh 30d
const CODE_TTL_SEC = 10 * 60;              // 授权码 10min、一次性
const DEVICE_CODE_TTL_SEC = 10 * 60;
const DEVICE_CODE_INTERVAL_SEC = 5;
const DEVICE_CODE_MAX_INTERVAL_SEC = 300;
const OAUTH_TOKEN_PREFIX = 'crh_';
const MAX_REVOKE_TOKEN_ROWS = 10_000;
const AUTO_REGISTER_LIMIT = 30;
const AUTO_REGISTER_WINDOW_MS = 10 * 60_000;
const AUTO_REGISTER_DESCRIPTION = '首次授权时自动注册的公共客户端';
const AUTO_REGISTER_DEFAULT_SCOPES = ['gateway:invoke'];

// ---------- 静态页路径（开发 server/ 下 public 在上层；构建后 dist/ 内同级） ----------
const PUBLIC_DIR = (() => {
  const candidates = [path.join(__dirname, '../../public'), path.join(__dirname, '../public')];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(__dirname, '../public');
})();

// ---------- 工具 ----------
const { sha256Hex } = require('../utils/key-hash');
const { isValidPkceChallenge, isValidPkceVerifier } = oauthClients;

function cleanDeviceText(value, max = 120) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function describeUserAgent(value) {
  const ua = cleanDeviceText(value, 500);
  if (!ua) return '';
  const os = /iPhone|iPad|iPod/i.test(ua) ? 'iOS'
    : /Android/i.test(ua) ? 'Android'
      : /Windows/i.test(ua) ? 'Windows'
        : /Mac OS X|Macintosh/i.test(ua) ? 'macOS'
          : /Linux/i.test(ua) ? 'Linux' : '';
  const app = /crewrouter-cli/i.test(ua) ? 'CrewRouter CLI'
    : /crewrouter-helper/i.test(ua) ? 'CrewRouter Helper'
      : /Edg\//i.test(ua) ? 'Edge'
        : /(?:Chrome|CriOS)\//i.test(ua) ? 'Chrome'
          : /(?:Firefox|FxiOS)\//i.test(ua) ? 'Firefox'
            : /Safari\//i.test(ua) ? 'Safari' : '';
  return [app, os].filter(Boolean).join(' · ') || ua.slice(0, 80);
}

function deviceFromRequest(req) {
  const body = req.body || {};
  return {
    name: cleanDeviceText(body.device_name ?? body.deviceName ?? req.headers?.['x-crewrouter-device-name'])
      || cleanDeviceText(req.headers?.['x-crewrouter-client'])
      || describeUserAgent(req.headers?.['user-agent']),
    id: cleanDeviceText(body.device_id ?? body.deviceId ?? req.headers?.['x-crewrouter-device-id'], 120),
  };
}

function deviceFromAuthorizationQuery(value = {}) {
  return {
    name: cleanDeviceText(value.device_name ?? value.deviceName),
    id: cleanDeviceText(value.device_id ?? value.deviceId, 120),
  };
}

function deviceLabel(row, fallbackId) {
  return cleanDeviceText(row?.device_name) || `设备 #${String(row?.id || fallbackId || '').slice(-6)}`;
}

function authorizationDeviceLabel(row) {
  const explicit = cleanDeviceText(row?.device_name);
  if (explicit) return explicit;
  const id = String(row?.root_id || '').replace(/^app:/, '');
  return id ? `设备 #${id.slice(-6)}` : '设备';
}

async function ensureOAuthTables() {
  if (tablesReady) return;
  await createOAuthTables();
  await migrateLegacyAuthorizations();
  tablesReady = true;
}

async function migrateLegacyAuthorizations() {
  await withOAuthTransaction(async conn => {
    await conn.query("SELECT pg_advisory_xact_lock(hashtext('crewrouter-oauth-legacy-authorizations'))");
    const connectorTable = await conn.query("SELECT to_regclass('public.agent_connectors') AS name");
    const rows = await conn.query(`
      SELECT a.*
        FROM oauth_authorizations a
       WHERE a.revoked_at IS NULL AND a.legacy_merged = FALSE
         AND (SELECT count(*) FROM oauth_tokens t
               WHERE t.authorization_id = a.id AND t.kind = 'refresh' AND t.rotated_from IS NULL)
             + (SELECT count(*) FROM oauth_auth_codes c
                 WHERE c.authorization_id = a.id AND NOT c.used)
             + (SELECT count(*) FROM oauth_device_codes d
                 WHERE d.authorization_id = a.id AND d.status = 'approved') > 1
       ORDER BY a.id`);
    for (const row of rows.rows) {
      // Connector rows cannot be attributed to one of the merged chains, so
      // keep those rare legacy rows bound to the old all-devices revoke path.
      if (connectorTable.rows[0]?.name) {
        const connectors = await conn.query('SELECT 1 FROM agent_connectors WHERE authorization_id = $1 LIMIT 1', [row.id]);
        if (connectors.rowCount) {
          await conn.query('UPDATE oauth_authorizations SET legacy_merged = TRUE WHERE id = $1', [row.id]);
          continue;
        }
      }
      const roots = await conn.query(`
        WITH RECURSIVE tree AS (
          SELECT id AS root_id, id AS token_id, created_at
            FROM oauth_tokens
           WHERE authorization_id = $1 AND kind = 'refresh' AND rotated_from IS NULL
          UNION
          SELECT tree.root_id, t.id, tree.created_at
            FROM tree JOIN oauth_tokens t ON t.rotated_from = tree.token_id
           WHERE t.authorization_id = $1
        )
        SELECT root_id, min(created_at) AS created_at, array_agg(DISTINCT token_id) AS token_ids
          FROM tree GROUP BY root_id ORDER BY min(created_at), root_id`, [row.id]);
      // 旧版 oauth_auth_codes 没有 created_at 列，按 10 分钟有效期反推签发时间。
      const codes = await conn.query(`SELECT code, expires_at - interval '10 minutes' AS created_at FROM oauth_auth_codes
        WHERE authorization_id = $1 AND NOT used ORDER BY expires_at, code`, [row.id]);
      const devices = await conn.query(`SELECT device_code_hash, created_at, device_name, device_id FROM oauth_device_codes
        WHERE authorization_id = $1 AND status = 'approved' ORDER BY created_at, device_code_hash`, [row.id]);
      const units = [
        ...roots.rows.map(item => ({ type: 'tokens', createdAt: item.created_at, ids: item.token_ids })),
        ...codes.rows.map(item => ({ type: 'code', createdAt: item.created_at, id: item.code })),
        ...devices.rows.map(item => ({ type: 'device', createdAt: item.created_at, id: item.device_code_hash,
          deviceName: item.device_name, deviceId: item.device_id })),
      ].sort((left, right) => new Date(left.createdAt) - new Date(right.createdAt));
      for (const unit of units.slice(1)) {
        const inserted = await conn.query(`
          INSERT INTO oauth_authorizations
            (user_id, client_id, created_at, mfa_method, mfa_verified_at, device_name, device_id, legacy_merged)
          VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE) RETURNING id`,
        [row.user_id, row.client_id, unit.createdAt, row.mfa_method, row.mfa_verified_at,
          unit.deviceName || '', unit.deviceId || '']);
        const authorizationId = inserted.rows[0].id;
        if (unit.type === 'tokens') {
          await conn.query('UPDATE oauth_tokens SET authorization_id = $1 WHERE id = ANY($2::bigint[])', [authorizationId, unit.ids]);
        } else if (unit.type === 'code') {
          await conn.query('UPDATE oauth_auth_codes SET authorization_id = $1 WHERE code = $2', [authorizationId, unit.id]);
        } else {
          await conn.query('UPDATE oauth_device_codes SET authorization_id = $1 WHERE device_code_hash = $2', [authorizationId, unit.id]);
        }
      }
    }
  });
}

function randomToken() {
  return OAUTH_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

function randomCode() {
  return crypto.randomBytes(32).toString('base64url');
}

function randomUserCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const chars = Array.from({ length: 8 }, () => alphabet[crypto.randomInt(alphabet.length)]);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

/** PKCE S256：base64url(sha256(verifier)) 与 challenge 恒时比较 */
function pkceMatches(verifier, challenge) {
  try {
    if (!isValidPkceVerifier(verifier) || !isValidPkceChallenge(challenge)) return false;
    const digest = crypto.createHash('sha256').update(verifier, 'ascii').digest();
    const expected = Buffer.from(String(challenge), 'base64url');
    return digest.length === expected.length && crypto.timingSafeEqual(digest, expected);
  } catch (e) {
    return false;
  }
}

/** 给 redirect_uri 追加查询参数（目标可能是带 query 的 loopback 地址） */
function appendQuery(uri, params) {
  const sep = uri.includes('?') ? '&' : '?';
  const qs = Object.entries(params)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return uri + sep + qs;
}

// ---------- 建表（懒执行一次；并发下 CREATE IF NOT EXISTS 幂等） ----------
let tablesReady = false;

async function createOAuthTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id      TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      first_party    BOOLEAN NOT NULL DEFAULT FALSE,
      client_type    TEXT NOT NULL DEFAULT 'public',
      redirect_uris  JSONB NOT NULL DEFAULT '[]'::jsonb,
      scopes         JSONB NOT NULL DEFAULT '[]'::jsonb,
      allow_loopback_any_path BOOLEAN NOT NULL DEFAULT FALSE,
      secret_hash    TEXT,
      secret_hint    TEXT,
      description    TEXT NOT NULL DEFAULT '',
      enabled        BOOLEAN NOT NULL DEFAULT TRUE,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  // 兼容旧版 oauth_clients（只有 client_id / name / first_party）。
  for (const statement of [
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'public'`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS redirect_uris JSONB NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS scopes JSONB NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS allow_loopback_any_path BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS secret_hash TEXT`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS secret_hint TEXT`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS logo_uri TEXT`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
  ]) {
    await pool.query(statement);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS oauth_auth_codes (
      code           TEXT PRIMARY KEY,
      client_id      TEXT NOT NULL,
      user_id        INTEGER NOT NULL,
      api_key_id     INTEGER,
      scope          TEXT NOT NULL,
      redirect_uri   TEXT,
      code_challenge TEXT NOT NULL,
      expires_at     TIMESTAMPTZ NOT NULL,
      used           BOOLEAN NOT NULL DEFAULT FALSE
    )
  `);

  await pool.query(`ALTER TABLE oauth_auth_codes ADD COLUMN IF NOT EXISTS redirect_uri TEXT`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      id            BIGSERIAL PRIMARY KEY,
      token_hash    TEXT NOT NULL UNIQUE,
      user_id       INTEGER NOT NULL,
      api_key_id    INTEGER,
      client_id     TEXT NOT NULL,
      scope         TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('access','refresh')),
      expires_at    TIMESTAMPTZ NOT NULL,
      revoked       BOOLEAN NOT NULL DEFAULT FALSE,
      rotated_from  BIGINT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at  TIMESTAMPTZ
    )
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_expires ON oauth_auth_codes (expires_at)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_oauth_tokens_rotated_from ON oauth_tokens (rotated_from)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user ON oauth_tokens (user_id)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS oauth_device_codes (
      device_code_hash TEXT PRIMARY KEY,
      user_code TEXT NOT NULL UNIQUE,
      client_id TEXT NOT NULL,
      user_id INTEGER,
      api_key_id INTEGER,
      scope TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','consumed')),
      expires_at TIMESTAMPTZ NOT NULL,
      interval_seconds INTEGER NOT NULL DEFAULT 5 CHECK (interval_seconds > 0),
      last_polled_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`ALTER TABLE oauth_device_codes ADD COLUMN IF NOT EXISTS api_key_id INTEGER`);
  await pool.query(`ALTER TABLE oauth_device_codes ADD COLUMN IF NOT EXISTS device_name TEXT NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE oauth_device_codes ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT ''`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_oauth_device_codes_expires ON oauth_device_codes (expires_at)`);

  await pool.query(`CREATE TABLE IF NOT EXISTS oauth_authorizations (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    mfa_method TEXT,
    mfa_verified_at TIMESTAMPTZ,
    device_name TEXT NOT NULL DEFAULT '',
    device_id TEXT NOT NULL DEFAULT '',
    legacy_merged BOOLEAN NOT NULL DEFAULT FALSE
  )`);
  await pool.query(`DROP INDEX IF EXISTS idx_oauth_active_application`);
  await pool.query(`ALTER TABLE oauth_authorizations ADD COLUMN IF NOT EXISTS device_name TEXT NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE oauth_authorizations ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE oauth_authorizations ADD COLUMN IF NOT EXISTS legacy_merged BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_oauth_authorizations_user_created
    ON oauth_authorizations (user_id, created_at DESC)`);
  for (const table of ['oauth_auth_codes', 'oauth_device_codes', 'oauth_tokens']) {
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS authorization_id BIGINT
      REFERENCES oauth_authorizations(id) ON DELETE CASCADE`);
  }
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_oauth_tokens_authorization ON oauth_tokens (authorization_id)`);
  await require('../utils/oauth-app-models').ensureSchema(pool);

  await pool.query(`ALTER TABLE oauth_authorizations ADD COLUMN IF NOT EXISTS mfa_method TEXT,
    ADD COLUMN IF NOT EXISTS mfa_verified_at TIMESTAMPTZ`);
  await pool.query(`CREATE TABLE IF NOT EXISTS oauth_approval_challenges (
    challenge TEXT PRIMARY KEY, user_id INTEGER NOT NULL, session_hash TEXT NOT NULL,
    request_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL
  ); CREATE TABLE IF NOT EXISTS oauth_approval_attempts (
    user_id INTEGER NOT NULL, attempt_window BIGINT NOT NULL, attempts INTEGER NOT NULL, PRIMARY KEY (user_id, attempt_window)
  ); CREATE TABLE IF NOT EXISTS oauth_approval_totp (
    user_id INTEGER NOT NULL, time_step BIGINT NOT NULL, PRIMARY KEY (user_id, time_step)
  )`);
  // 内置种子 client：存在即跳过；实际校验始终以代码内置定义为准。
  for (const c of oauthClients.BUILTIN_CLIENTS) {
    await pool.query(
      `INSERT INTO oauth_clients
         (client_id, name, first_party, client_type, redirect_uris, scopes, allow_loopback_any_path, enabled, description)
       VALUES ($1, $2, TRUE, 'public', '[]'::jsonb, $3::jsonb, TRUE, TRUE, $4)
       ON CONFLICT (client_id) DO NOTHING`,
      [c.client_id, c.name, JSON.stringify(c.scopes), c.description || '']
    );
  }

  // 轻量清理：超过 1 天的过期授权码
  await pool.query(`DELETE FROM oauth_auth_codes WHERE expires_at < now() - interval '1 day'`);

  await pool.query(`DELETE FROM oauth_device_codes WHERE expires_at < now() - interval '1 day'`);

  await pool.query(`DELETE FROM oauth_approval_challenges WHERE expires_at < now();
    DELETE FROM oauth_approval_attempts WHERE attempt_window < floor(extract(epoch FROM now()) / 300)::bigint - 1;
    DELETE FROM oauth_approval_totp WHERE time_step < floor(extract(epoch FROM now()) / 30)::bigint - 2`);
}

// ---------- 客户端首次使用时自动注册（公共客户端） ----------
// 管理员不再需要先在后台登记：未知 client_id 携带合法的 PKCE 授权参数或
// 设备码请求首次出现时，自动登记为公共客户端，回调与 scope 在同意页展示，
// 后续回调严格按首次登记值匹配。可用 config.oauth.autoRegisterClients=false 关闭。
function autoClientRegistrationEnabled() {
  return !(config.oauth && config.oauth.autoRegisterClients === false);
}

function parseAutoRegisterScopes(scopeValue) {
  const requested = String(scopeValue || '').trim().split(/[\s+]+/).filter(Boolean);
  if (requested.length === 0) return [...AUTO_REGISTER_DEFAULT_SCOPES];
  const scopes = [...new Set(requested)];
  if (!scopes.every((scope) => Object.prototype.hasOwnProperty.call(oauthClients.SCOPE_DEFINITIONS, scope))) return null;
  return scopes;
}

async function autoRegisterClient({ clientId, name, scopes, redirectUris = [], req }) {
  if (!autoClientRegistrationEnabled()) return null;
  const id = String(clientId || '').trim();
  if (!oauthClients.CLIENT_ID_RE.test(id)) return null;
  if (oauthClients.BUILTIN_CLIENTS.some((client) => client.client_id === id)
      || oauthClients.configClients(config).some((client) => client.client_id === id)) return null;
  if (!Array.isArray(scopes) || scopes.length === 0) return null;
  const limit = consumeRateLimit(`oauth-auto-register:${req?.ip || 'unknown'}`, AUTO_REGISTER_LIMIT, AUTO_REGISTER_WINDOW_MS);
  if (!limit.allowed) return null;
  const redirects = oauthClients.normalizeRedirectUris(redirectUris);
  if (!redirects.ok) return null;
  const clientName = cleanDeviceText(name, 120) || id;
  try {
    const result = await pool.query(
      `INSERT INTO oauth_clients
         (client_id, name, first_party, client_type, redirect_uris, scopes,
          allow_loopback_any_path, secret_hash, secret_hint, description, enabled)
       VALUES ($1, $2, FALSE, 'public', $3::jsonb, $4::jsonb, FALSE, NULL, NULL, $5, TRUE)
       ON CONFLICT (client_id) DO NOTHING
       RETURNING client_id`,
      [id, clientName, JSON.stringify(redirects.value), JSON.stringify(scopes), AUTO_REGISTER_DESCRIPTION]
    );
    if (result.rows.length > 0) {
      Logger.info(`[OAuth授权] 客户端 ${id} 首次请求时自动注册（scopes=${scopes.join(' ')}）`);
    }
  } catch (error) {
    if (error && error.code === '42P01') return null;
    throw error;
  }
  return oauthClients.resolveClient(pool, config, id);
}

// ---------- authorize 参数校验（GET 页面 / info / approve 共用） ----------
async function validateAuthorizeParams(query, req) {
  let client = await oauthClients.resolveClient(pool, config, query.client_id);
  if (!client && autoClientRegistrationEnabled()) {
    // 先校验请求形态，畸形或危险的请求不会产生客户端记录。
    if (query.response_type && query.response_type !== 'code') return { error: 'unsupported_response_type' };
    const challenge = String(query.code_challenge || '');
    if (!isValidPkceChallenge(challenge) || query.code_challenge_method !== 'S256') {
      return { error: 'invalid_request' };
    }
    const redirectRaw = String(query.redirect_uri || '');
    if (!oauthClients.parseRedirectUri(redirectRaw)) return { error: 'invalid_redirect_uri' };
    const scopes = parseAutoRegisterScopes(query.scope);
    if (!scopes) return { error: 'invalid_scope' };
    client = await autoRegisterClient({
      clientId: query.client_id,
      name: query.client_name ?? query.clientName,
      scopes,
      redirectUris: [redirectRaw],
      req,
    });
  }
  if (!client || client.enabled === false) return { error: 'invalid_client' };
  if (query.response_type && query.response_type !== 'code') return { error: 'unsupported_response_type' };
  const redirectUri = oauthClients.matchRedirectUri(client, String(query.redirect_uri || ''));
  if (!redirectUri) return { error: 'invalid_redirect_uri' };
  const scope = oauthClients.normalizeScopeRequest(query.scope, client);
  if (!scope) return { error: 'invalid_scope' };
  const challenge = String(query.code_challenge || '');
  if (!isValidPkceChallenge(challenge) || query.code_challenge_method !== 'S256') {
    return { error: 'invalid_request' };
  }
  return {
    client,
    redirectUri,
    scope,
    codeChallenge: challenge,
    state: String(query.state || ''),
    device: deviceFromAuthorizationQuery(query),
  };
}

/** HTML 导航入口未登录 → 302 登录页（JSON 401 只适合 XHR） */
function requireAuthHtml(req, res, next) {
  if (!req.session.user) {
    return res.redirect('/?error=login_required');
  }
  next();
}

function renderAuthorizeError(res, desc) {
  res.status(400).send(
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<link rel="stylesheet" href="/css/layers.css?v=2.1.0">` +
    `<link rel="stylesheet" href="/blora/blora.css?v=2.1.0">` +
    `<link rel="stylesheet" href="/blora/tokens.dark.css?v=2.1.0">` +
    `<title>授权失败</title></head><body class="blora-page blora-scope">` +
    `<main class="blora-container blora-container--prose blora-stack">` +
    `<h1 class="blora-h2">无法继续授权</h1><p class="blora-text-muted">${desc}</p>` +
    `<a class="blora-button" data-variant="outline" href="/console">返回控制台</a>` +
    `</main></body></html>`
  );
}

// ---------- 授权入口（控制台 session 即 SSO） ----------
router.get('/oauth/authorize', requireAuthHtml, async (req, res) => {
  await ensureOAuthTables();
  const v = await validateAuthorizeParams(req.query, req);
  if (v.error) {
    Logger.warn(`[OAuth授权] 参数校验失败: ${v.error} client=${req.query.client_id}`);
    return renderAuthorizeError(res, '授权链接无效或已过期，请从客户端重新发起。');
  }
  // 校验通过后交由独立确认页（读取 URL 参数自行拉取 info 数据）
  res.sendFile(path.join(PUBLIC_DIR, 'pages/oauth-consent.html'));
});

// ---------- 确认页数据：应用名、实际授权范围与强化验证方式 ----------
router.get('/oauth/authorize/info', requireAuth, async (req, res) => {
  await ensureOAuthTables();
  const v = await validateAuthorizeParams(req.query, req);
  if (v.error) {
    return res.status(400).json({ ok: false, error: v.error });
  }
  const user = await authorizationUser(pool, req.session.user.id);
  if (!user) return res.status(401).json({ error: 'login_required' });
  const scope = accountScopes(v.scope, user).join(' ');
  if (!scope) return res.status(403).json({ error: 'invalid_scope' });
  res.set('Cache-Control', 'no-store');
  res.json({
    csrfToken: ensureCsrfToken(req),
    stepUp: { required: stepUp.requiresStepUp(scope), methods: stepUp.methods(user, scope) },
    client: {
      id: v.client.client_id,
      name: v.client.name,
      type: v.client.type,
      first_party: v.client.first_party === true,
      description: v.client.description || '',
      logo_uri: v.client.logo_uri || null,
    },
    scopes: scope.split(/\s+/),
    redirectUri: v.redirectUri,
    state: v.state,
    device: { name: cleanDeviceText(v.device?.name), id: cleanDeviceText(v.device?.id, 120) },
  });
});

// ---------- 同意/拒绝：签发一次性 code 并 302 回 loopback ----------
router.post('/oauth/authorize/approve', requireAuth, csrfProtection, asyncRoute(async (req, res) => {
  await ensureOAuthTables();
  const body = req.body || {};
  const decision = body.decision;
  if (!['approve', 'deny'].includes(decision)) return res.status(400).json({ error: 'invalid_request' });
  const v = await validateAuthorizeParams(body, req);
  if (v.error) {
    Logger.warn(`[OAuth授权] approve 参数校验失败: ${v.error} user=${req.session.user.id}`);
    return renderAuthorizeError(res, '授权请求参数无效，请从客户端重新发起。');
  }

  // 拒绝：按 RFC 6749 §4.1.2.1 回 error=access_denied
  if (decision === 'deny') {
    Logger.info(`[OAuth授权] 用户 ${req.session.user.username} 拒绝了 ${v.client.client_id} 的授权`);
    return res.redirect(302, appendQuery(v.redirectUri, { error: 'access_denied', state: v.state }));
  }

  const code = randomCode();
  const outcome = await withOAuthTransaction(async conn => {
    const userId = req.session.user.id;
    // 浏览器确认请求必须继续携带授权链接中的设备身份；不能以确认页
    // 请求自身的 User-Agent 覆盖它，否则同一应用的多个客户端会被归到同一设备。
    const device = {
      name: cleanDeviceText(v.device?.name) || cleanDeviceText(deviceFromRequest(req).name),
      id: cleanDeviceText(v.device?.id, 120) || cleanDeviceText(deviceFromRequest(req).id, 120),
    };
    await lockTokenPrincipal(conn, userId, v.client.client_id);
    const user = await authorizationUser(conn, userId, true);
    if (!user) return { ok: false };
    const scope = accountScopes(v.scope, user).join(' ');
    if (!scope) return { ok: false };
    const proof = await stepUp.approveStepUp(conn, req, user, scope, approveHash(v, scope));
    if (!proof.ok) return proof;
    const authorizationId = await authorizeApplication(conn, userId, v.client.client_id, proof.method, device);
    await conn.query(
      `INSERT INTO oauth_auth_codes (code, client_id, user_id, authorization_id, scope, redirect_uri, code_challenge, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + ($8 || ' seconds')::interval)`,
      [sha256Hex(code), v.client.client_id, userId, authorizationId, scope, v.redirectUri, v.codeChallenge, String(CODE_TTL_SEC)]
    );
    return proof;
  });
  if (!outcome.ok) return approvalError(res, outcome);
  const redirect = appendQuery(v.redirectUri, { code, state: v.state });
  return req.headers.accept === 'application/json' ? res.json({ redirect }) : res.redirect(302, redirect);
}));

// ---------- 签发 token 对（库内只存哈希） ----------
// access 行的 rotated_from 指向同批签发的 refresh 行：让吊销链遍历能覆盖每一代 access
async function lockTokenPrincipal(conn, userId, clientId) {
  // Every application writer of a rotation edge uses this lock before reading
  // or modifying tokens. Revocation therefore sees children committed by any
  // earlier rotation, and later rotations see the revoked parent.
  await conn.query(
    "SELECT pg_advisory_xact_lock(hashtext('crewrouter-oauth-token-principal'), hashtext($1))",
    [JSON.stringify([String(userId), clientId])]
  );
}

async function withOAuthTransaction(operation) {
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    await conn.query("SET LOCAL statement_timeout = '5s'");
    const result = await operation(conn);
    await conn.query('COMMIT');
    return result;
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { conn.release(); }
}

async function authorizeApplication(conn, userId, clientId, method = null, device = null) {
  await lockTokenPrincipal(conn, userId, clientId);
  const deviceName = cleanDeviceText(device?.device_name ?? device?.deviceName ?? device?.name);
  const deviceId = cleanDeviceText(device?.device_id ?? device?.deviceId ?? device?.id, 120);
  const result = await conn.query(
    `INSERT INTO oauth_authorizations
       (user_id, client_id, mfa_method, mfa_verified_at, device_name, device_id)
     VALUES ($1, $2, $3::text, CASE WHEN $3::text IS NOT NULL THEN now() END, $4, $5)
     RETURNING id`, [userId, clientId, method, deviceName, deviceId]);
  return result.rows[0].id;
}

async function activeApplication(conn, row) {
  if (row.authorization_id == null) return true; // 存量绑定 Key 的凭据。
  const result = await conn.query(`SELECT id FROM oauth_authorizations
    WHERE id = $1 AND user_id = $2 AND client_id = $3 AND revoked_at IS NULL`,
  [row.authorization_id, row.user_id, row.client_id]);
  return result.rowCount === 1;
}

function accessLifetime(row) {
  return row.authorization_id == null ? ACCESS_TTL_SEC : 15 * 60;
}

async function issueTokenPair(conn, row, parent = null, scope = row.scope) {
  const accessToken = randomToken();
  const refreshToken = randomToken();
  const identity = [row.user_id, row.api_key_id ?? null, row.client_id, scope, row.authorization_id ?? null];
  const r = await conn.query(
    `INSERT INTO oauth_tokens (token_hash, user_id, api_key_id, client_id, scope, authorization_id, kind, expires_at, rotated_from)
     VALUES ($1, $2, $3, $4, $5, $6, 'refresh', now() + ($7 || ' seconds')::interval, $8) RETURNING id`,
    [sha256Hex(refreshToken), ...identity, String(REFRESH_TTL_SEC), parent]);
  await conn.query(
    `INSERT INTO oauth_tokens (token_hash, user_id, api_key_id, client_id, scope, authorization_id, kind, expires_at, rotated_from)
     VALUES ($1, $2, $3, $4, $5, $6, 'access', now() + ($7 || ' seconds')::interval, $8)`,
    [sha256Hex(accessToken), ...identity, String(accessLifetime(row)), r.rows[0].id]);
  return { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer',
    scope, expires_in: accessLifetime(row), api_key_id: row.api_key_id ?? null };
}

// ---------- 吊销整条轮换链：向上找根，再向下递归吊销全部后代 ----------
// （rotated_from 同时承载两种父子边：refresh→下一代 refresh、refresh→同批 access，
//   因此自根向下的递归可覆盖链上每一代 token）
async function revokeChain(tokenRow, reason = '检测到 refresh 重用', availableConnection = null) {
  const conn = availableConnection || await pool.connect();
  try {
    await conn.query('BEGIN');
    await conn.query("SET LOCAL statement_timeout = '5s'");
    await lockTokenPrincipal(conn, tokenRow.user_id, tokenRow.client_id);
    const result = await conn.query(
      `WITH RECURSIVE ancestor_walk AS (
         SELECT id, rotated_from FROM oauth_tokens
          WHERE id = $1 AND user_id = $2 AND client_id = $3
         UNION
         SELECT p.id, p.rotated_from FROM oauth_tokens p
          JOIN ancestor_walk a ON p.id = a.rotated_from
          WHERE p.user_id = $2 AND p.client_id = $3
       ), ancestors AS MATERIALIZED (
         SELECT id, rotated_from FROM ancestor_walk LIMIT ($4::int + 1)
       ), component_walk AS (
         SELECT id FROM ancestors WHERE (SELECT count(*) FROM ancestors) <= $4
         UNION
         SELECT child.id FROM oauth_tokens child
          JOIN component_walk parent ON child.rotated_from = parent.id
          WHERE child.user_id = $2 AND child.client_id = $3
       ), component AS MATERIALIZED (
         SELECT id FROM component_walk LIMIT ($4::int + 1)
       ), budget AS (
         SELECT (SELECT count(*) FROM ancestors) AS ancestor_count,
                (SELECT count(*) FROM component) AS component_count
       ), changed AS (
         UPDATE oauth_tokens t SET revoked = TRUE
          WHERE t.user_id = $2 AND t.client_id = $3
            AND t.id IN (SELECT id FROM component)
            AND (SELECT ancestor_count <= $4 AND component_count <= $4 FROM budget)
          RETURNING t.id
       )
       SELECT ancestor_count, component_count,
              ancestor_count > $4 OR component_count > $4 AS limited,
              (SELECT count(*) FROM changed) AS revoked_count,
              ARRAY(SELECT id FROM ancestors WHERE rotated_from IS NULL) AS root_ids
         FROM budget`,
      [tokenRow.id, tokenRow.user_id, tokenRow.client_id, MAX_REVOKE_TOKEN_ROWS]
    );
    const outcome = result.rows[0];
    if (!outcome || outcome.limited) {
      throw Object.assign(new Error('OAuth 授权链超过安全处理上限，撤销未完成'), { code: 'OAUTH_REVOKE_LIMIT' });
    }
    await conn.query('COMMIT');
    // UNION deduplication terminates cycles. In a malformed cyclic component
    // there is no true root; the entire connected component in this principal
    // scope is still revoked, without following foreign user/client edges.
    const root = outcome.root_ids.length ? outcome.root_ids.join(',') : 'none';
    Logger.warn(`[OAuth授权] ${reason}，已吊销关联授权（roots=${root} tokens=${outcome.revoked_count} client=${tokenRow.client_id} user=${tokenRow.user_id}）`);
    return outcome;
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!availableConnection) conn.release();
  }
}

function sendTokenError(res, error, description) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  const status = error === 'invalid_client' ? 401 : 400;
  res.statusCode = status;
  if (typeof res.status === 'function') res.status(status);
  return res.json({ error, ...(description ? { error_description: description } : {}) });
}

function sendClientAuthError(res, client) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  res.statusCode = 401;
  if (client && client.type === 'confidential') {
    res.set('WWW-Authenticate', 'Basic realm="CrewRouter OAuth"');
  }
  return res.status(401).json({ error: 'invalid_client' });
}

// ---------- Desktop Web Session 交换（一次性授权码 + PKCE） ----------
router.post('/oauth/desktop-session', async (req, res) => {
  await ensureOAuthTables();
  const { code, client_id: clientId, code_verifier: verifier } = req.body || {};
  if (!code || clientId !== 'crewrouter-desktop' || !verifier) return sendTokenError(res, 'invalid_request');
  const client = await oauthClients.resolveClient(pool, config, clientId);
  if (!client || client.enabled === false || client.type !== 'public' || client.client_id !== 'crewrouter-desktop') {
    return sendClientAuthError(res, client);
  }
  const codeHash = sha256Hex(String(code));
  const found = await pool.query('SELECT * FROM oauth_auth_codes WHERE code = $1 OR code = $2', [codeHash, String(code)]);
  const row = found.rows[0];
  if (!row || row.client_id !== clientId) return sendTokenError(res, 'invalid_grant');
  const claim = await pool.query('UPDATE oauth_auth_codes SET used = TRUE WHERE code = $1 AND used = FALSE RETURNING code', [row.code]);
  if (claim.rowCount === 0 || new Date(row.expires_at) < new Date() || !pkceMatches(verifier, row.code_challenge)) return sendTokenError(res, 'invalid_grant');
  const userResult = await pool.query('SELECT id, username, email, avatar, is_admin, balance, refund_balance FROM users WHERE id = $1', [row.user_id]);
  const user = userResult.rows[0];
  if (!user) return sendTokenError(res, 'invalid_grant');
  await issueSession(req, user, { extras: { method: 'oauth_desktop' } });
  await new Promise((resolve, reject) => req.session.save((error) => error ? reject(error) : resolve()));
  Logger.info(`[OAuth授权] Desktop Web Session 已建立: user=${user.username}`);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, loginUrl: '/oauth/desktop-ticket?ticket=' + encodeURIComponent(issueTicket(user.id)) });
});

// Tauri WebView 跨平台写入 HttpOnly Cookie 无统一 API，改由目标站自己种 session cookie 后 302。
router.get('/oauth/desktop-ticket', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  const sendInvalidPage = () => res.status(400)
    .set('Content-Type', 'text/html; charset=utf-8')
    .send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>登录失败</title><body><p>登录票据无效或已过期，请回到 CrewRouter Desktop 重新登录。</p></body></html>');
  try {
    const ticket = req.query.ticket;
    if (typeof ticket !== 'string' || !ticket || ticket.length > 128) return sendInvalidPage();
    const userId = consumeTicket(ticket);
    if (userId == null) return sendInvalidPage();
    const userResult = await pool.query('SELECT id, username, email, avatar, is_admin, balance, refund_balance FROM users WHERE id = $1', [userId]);
    const user = userResult.rows[0];
    if (!user) return sendInvalidPage();
    await issueSession(req, user, { extras: { method: 'oauth_desktop_ticket' } });
    await new Promise((resolve, reject) => req.session.save((error) => error ? reject(error) : resolve()));
    Logger.info(`[OAuth授权] Desktop 登录票据已兑换: user=${user.username}`);
    return res.redirect(302, '/console');
  } catch (error) {
    Logger.error('[OAuth授权] Desktop 登录票据兑换失败:', error.message);
    return res.status(500)
      .set('Content-Type', 'text/html; charset=utf-8')
      .send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>登录失败</title><body><p>登录服务暂时不可用，请稍后重试。</p></body></html>');
  }
});

// ---------- token 端点（机器调用，无 session） ----------
router.post('/oauth/device/code', async (req, res) => {
  try {
    await ensureOAuthTables();
    const p = req.body || {};
    const credentials = oauthClients.clientCredentials(req, p);
    if (credentials.basic && p.client_id && p.client_id !== credentials.basic.clientId) return sendClientAuthError(res, null);
    const clientId = String(credentials.clientId || '');
    let client = await oauthClients.resolveClient(pool, config, clientId);
    if (!client && autoClientRegistrationEnabled() && !credentials.basic && !credentials.clientSecret) {
      const scopes = parseAutoRegisterScopes(p.scope);
      if (!scopes) return sendTokenError(res, 'invalid_scope');
      client = await autoRegisterClient({
        clientId,
        name: p.client_name ?? p.clientName,
        scopes,
        redirectUris: [],
        req,
      });
    }
    if (!client || client.enabled === false || !oauthClients.authenticateClient(client, req, p)) return sendClientAuthError(res, client);
    const scope = oauthClients.normalizeScopeRequest(p.scope, client);
    if (!scope) return sendTokenError(res, 'invalid_scope');

    let userCode;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = randomUserCode();
      const exists = await pool.query('SELECT 1 FROM oauth_device_codes WHERE user_code = $1', [candidate]);
      if (!exists.rowCount) { userCode = candidate; break; }
    }
    if (!userCode) throw new Error('unable to allocate user code');
    const deviceCode = randomToken();
    const device = deviceFromRequest(req);
    await pool.query(
      `INSERT INTO oauth_device_codes
         (device_code_hash, user_code, client_id, scope, expires_at, interval_seconds, device_name, device_id)
       VALUES ($1, $2, $3, $4, now() + ($5 || ' seconds')::interval, $6, $7, $8)`,
      [sha256Hex(deviceCode), userCode, clientId, scope, String(DEVICE_CODE_TTL_SEC), DEVICE_CODE_INTERVAL_SEC, device.name, device.id]
    );
    const verificationUri = `${configIssuer(req)}/oauth/device`;
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    return res.json({ device_code: deviceCode, user_code: userCode, verification_uri: verificationUri,
      verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
      expires_in: DEVICE_CODE_TTL_SEC, interval: DEVICE_CODE_INTERVAL_SEC });
  } catch (error) {
    Logger.error('[OAuth授权] 设备码签发失败:', error.message);
    return res.status(503).json({ error: 'temporarily_unavailable' });
  }
});

async function authorizationUser(db, id, lock = false) {
  const result = await db.query(`SELECT id, is_admin, two_factor_enabled, totp_secret, passkeys
    FROM users WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return result.rows[0];
}

function approveHash(v, scope) {
  return stepUp.requestHash(['code', v.client.client_id, v.scope, scope, v.redirectUri, v.codeChallenge, v.state]);
}

function deviceHash(device, scope) {
  return stepUp.requestHash(['device', device.client_id, scope, device.device_code_hash]);
}

function approvalError(res, outcome) {
  return res.status(outcome.limited ? 429 : 403).json({ error: 'verification_required',
    error_description: outcome.limited ? '验证尝试过多，请稍后重试。' : '请使用为本次授权配置的通行密钥或验证器代码。' });
}

router.post('/oauth/authorize/passkey', requireAuth, csrfProtection, asyncRoute(async (req, res) => {
  await ensureOAuthTables();
  const user = await authorizationUser(pool, req.session.user.id);
  if (!user) return res.status(401).json({ error: 'login_required' });
  let scope, hash;
  if (req.body?.user_code) {
    const found = await pool.query(`SELECT * FROM oauth_device_codes WHERE user_code = $1
      AND status = 'pending' AND expires_at > now()`, [String(req.body.user_code)]);
    const device = found.rows[0];
    if (!device) return res.status(400).json({ error: 'invalid_request' });
    const client = await oauthClients.resolveClient(pool, config, device.client_id);
    if (!client?.enabled || !oauthClients.normalizeScopeRequest(device.scope, client)) return res.status(400).json({ error: 'invalid_scope' });
    scope = accountScopes(device.scope, user).join(' ');
    hash = deviceHash(device, scope);
  } else {
    const v = await validateAuthorizeParams(req.body || {}, req);
    if (v.error) return res.status(400).json({ error: v.error });
    scope = accountScopes(v.scope, user).join(' ');
    hash = approveHash(v, scope);
  }
  const options = req.body?.verification_method === 'totp'
    ? (stepUp.methods(user, scope).includes('totp') && { challenge: await stepUp.storeChallenge(pool, req, user, hash) })
    : (stepUp.requiresStepUp(scope) && await stepUp.challengeOptions(pool, req, user, hash));
  res.set('Cache-Control', 'no-store');
  return options ? res.json(options) : res.status(403).json({ error: 'passkey_unavailable' });
}));

const LOCAL_LOGO_URI_RE = /^\/(?:icons|assets)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:svg|png|webp|gif|jpe?g|ico)$/i;
function localClientLogo(value) {
  return typeof value === 'string' && LOCAL_LOGO_URI_RE.test(value) ? value : '/icons/oauth-app.svg';
}

const DEVICE_SCOPE_TITLES = {
  'gateway:invoke': '模型网关调用',
  'events:report': '客户端事件上报',
  'console:read': '控制台只读',
  'console:write': '控制台修改',
  'keys:manage': '管理 API Key',
  'connector:manage': '本机远程连接',
  'providers:manage': '管理供应商与模型',
  'authorizations:manage': '管理应用授权',
  'admin:manage': '管理员操作',
  'shortcuts:manage': '管理快捷指令',
  'github_actions:manage': 'GitHub Actions 仓库绑定',
};

function renderScopeItems(scopes, esc) {
  return scopes.map(s => {
    const title = DEVICE_SCOPE_TITLES[s] || oauthClients.SCOPE_DEFINITIONS[s]?.description || s;
    return `<li class="oc-scope-item">
      <span class="oc-scope-item__icon" aria-hidden="true"><span data-fluent-icon="checkmark-16-regular" data-fluent-size="13"></span></span>
      <span class="oc-scope-item__title">${esc(title)}</span>
      <code class="oc-scope-item__code">${esc(s)}</code>
    </li>`;
  }).join('');
}

function renderDeviceShell(body, title = '设备授权', options = {}) {
  const esc = value => String(value || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeTitle = esc(title || '设备授权');
  const heading = options.hideTitle
    ? ''
    : `<h1 class="oc-shell__title" id="auth-title">${safeTitle}</h1>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <script>
    (function () {
      var mode = localStorage.getItem('theme') || 'system';
      var dark = mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.classList.toggle('dark', dark);
      document.documentElement.classList.toggle('light', !dark);
      document.documentElement.classList.add(dark ? 'dark' : 'light');
      document.documentElement.setAttribute('data-blora-color-scheme', dark ? 'dark' : 'light');
    }());
  </script>
  <title>${safeTitle} - CrewRouter</title>
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
  <script type="module" src="/vendor/blora-2.0.8/auto.js?v=restore-0930-20261003"></script>
  <link rel="stylesheet" href="/vendor/blora-2.0.8/blora.flat.min.css?v=flat-20261227a">
  <link rel="stylesheet" href="/vendor/blora-2.0.8/tokens.dark.css?v=restore-0930-20261003">
  <script src="/js/blora-foundation.js?v=restore-0930-20261003"></script>
  <link rel="stylesheet" href="/css/auth-shell.css?v=claude-login-20261217">
  <link rel="stylesheet" href="/css/edition-badge.css?v=restore-0930-20261003">
  <link rel="stylesheet" data-crewrouter-skin="liquid" href="/css/liquid-glass.css?v=cr-liquid-53">
  <script src="/js/theme-runtime.js?v=cr-liquid-52" defer></script>
  <script src="/js/liquid-optics.js?v=cr-liquid-52" defer></script>
  <script src="/js/liquid-switch.js?v=cr-liquid-52" defer></script>
  <script src="/js/liquid-glass.js?v=cr-liquid-59" defer></script>
  <link rel="stylesheet" data-crewrouter-skin="liquid" href="/css/liquid-glass-pages.css?v=cr-liquid-52">
  <script src="/js/oauth-client-icon.js"></script>
  <link rel="stylesheet" href="/css/fluent-icons.css?v=icons-stats-20261228a">
  <script src="/js/vendor/fluent-icons.js?v=icons-stats-20261228a"></script>
  <link rel="stylesheet" data-crewrouter-skin="liquid" href="/css/liquid-material.css?v=surfaces-glass-20261231d">
  <link rel="stylesheet" href="/css/oauth-flow.css?v=oauth-flow-20261227">
</head>
<body class="blora-page lg-scope oc-flow-page">
  <main class="oc-flow-main">
    <section class="blora-card oc-shell" aria-labelledby="auth-title">
      <header class="oc-topbar">
        <span class="oc-brand">
          <span class="oc-brand__logo"><img src="/icon-192.png" width="28" height="28" alt=""></span>
          <span class="oc-brand__name">CrewRouter</span>
          <span class="brand-edition-badge" data-edition-badge hidden></span>
        </span>
        <button id="themeToggle" class="blora-button" data-variant="ghost" data-size="sm" type="button" title="切换主题" aria-label="切换主题"><span class="icon-sun" data-fluent-icon="weather-sunny-20-regular" data-fluent-size="16" aria-hidden="true"></span><span class="icon-moon" data-fluent-icon="weather-moon-20-regular" data-fluent-size="16" style="display:none" aria-hidden="true"></span><span class="icon-system" data-fluent-icon="desktop-20-regular" data-fluent-size="16" style="display:none" aria-hidden="true"></span></button>
      </header>
      ${heading}
      ${body}
    </section>
  </main>
  <script src="/js/theme.js?v=oauth-theme-1"></script>
  <script src="/js/edition-badge.js?v=restore-0930-20261003"></script>
  <script src="/js/oauth-approval.js?v=oauth-flow-20261227" defer></script>
  <script src="/js/oauth-device-page.js?v=oauth-flow-20261227" defer></script>
</body>
</html>`;
}

function renderDeviceResult({ approved }) {
  const icon = approved ? 'checkmark-circle-20-regular' : 'dismiss-circle-20-regular';
  const heading = approved ? '已批准设备授权' : '已拒绝设备授权';
  return renderDeviceShell(`
    <div class="oc-result">
      <span class="oc-result__badge oc-result__badge--${approved ? 'success' : 'denied'}" aria-hidden="true"><span data-fluent-icon="${icon}" data-fluent-size="36"></span></span>
      <h1 class="oc-result__title" id="auth-title">${heading}</h1>
      <div class="oc-actions oc-actions--stack">
        <a class="blora-button" data-variant="primary" href="/console">返回控制台</a>
      </div>
    </div>
  `, '设备授权结果', { hideTitle: true });
}

function renderDeviceInvalidPage(message, title = '无法授权') {
  const esc = value => String(value || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return renderDeviceShell(`
    <p class="oc-error-text">${esc(message)}</p>
    <div class="oc-actions oc-actions--stack">
      <a class="blora-button" data-variant="primary" href="/oauth/device">重新输入</a>
    </div>
  `, title);
}

router.get('/oauth/device', async (req, res) => {
  await ensureOAuthTables();
  if (!req.session.user) return res.redirect('/?error=login_required');
  const userCode = String(req.query.user_code || '').toUpperCase();
  const csrfToken = ensureCsrfToken(req) || '';
  const esc = value => String(value || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const send = html => res.set('Cache-Control', 'no-store').send(html);
  if (req.query.approved === '1') return send(renderDeviceResult({ approved: true }));
  if (!userCode) {
    return send(renderDeviceShell(`
      <form class="oc-entry-form" method="get" action="/oauth/device">
        <div class="oc-field">
          <label class="sr-only" for="odUserCode">用户码</label>
          <input id="odUserCode" class="blora-input oc-code-input" name="user_code" required minlength="9" maxlength="9" pattern="[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}" aria-label="用户码" title="格式如 ABCD-2345" autocapitalize="characters" autocomplete="one-time-code" spellcheck="false" placeholder="XXXX-XXXX">
        </div>
        <div class="oc-actions">
          <button type="submit" class="blora-button" data-variant="primary">继续</button>
        </div>
      </form>
    `, '输入用户码'));
  }
  const notFoundPage = () => send(renderDeviceInvalidPage('用户码无效、已过期或已被使用', '用户码无效'));
  if (!/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(userCode)) return notFoundPage();
  const found = await pool.query(
    `SELECT d.user_code, d.client_id, d.scope, d.device_name, d.device_id FROM oauth_device_codes d
      WHERE d.user_code = $1 AND d.status = 'pending' AND d.expires_at > now()`, [userCode]
  );
  const row = found.rows[0];
  if (!row) return notFoundPage();
  const client = await oauthClients.resolveClient(pool, config, row.client_id);
  const user = await authorizationUser(pool, req.session.user.id);
  if (!client?.enabled || !user || !oauthClients.normalizeScopeRequest(row.scope, client)) {
    return send(renderDeviceInvalidPage('授权请求已失效'));
  }
  const scopes = accountScopes(row.scope, user);
  if (!scopes.length) {
    return send(renderDeviceInvalidPage('当前账户无法授予该请求的权限'));
  }
  const verification = stepUp.methods(user, scopes.join(' '));
  const deviceName = deviceLabel(row);
  const isGithubActionsClient = row.client_id === 'blora-github-actions';
  // 绑定 Key 用于模型路由：只列出本人启用中的 Key。账户没有 Key 时允许不绑定，
  // 以兼容只做管理/域名登录的客户端（如 crewrouter-cli）；有 Key 时必须选择。
  const apiKeys = isGithubActionsClient
    ? await pool.query(
      `SELECT id, name FROM api_keys WHERE user_id = $1 AND enabled = TRUE
         AND (expires_at IS NULL OR expires_at > now()) AND permissions @> '["gateway.chat"]'::jsonb ORDER BY id`,
      [req.session.user.id]
    )
    : { rows: [] };
  const keyOptions = apiKeys.rows.map(key => {
    const label = `${key.name || `Key #${key.id}`}（#${key.id}）`;
    return `<option value="${key.id}">${esc(label)}</option>`;
  }).join('');
  let ghExtraFields = '';
  if (isGithubActionsClient) {
    const identityResult = await pool.query(
      `SELECT metadata FROM user_identities WHERE user_id = $1 AND provider = 'github' LIMIT 1`,
      [req.session.user.id]
    );
    const linkedLogin = identityResult.rows[0]?.metadata?.login || '';
    const preRepo = String(req.query.gh_repo || '').trim().slice(0, 255);
    const preWorkflow = String(req.query.gh_workflow || '').trim().slice(0, 255) || '.github/workflows/blora.yml';
    ghExtraFields = `
        <div class="oc-field" style="margin-top:12px;">
          <label class="oc-field__label" for="odGhRepo">GitHub 仓库（owner/repo）</label>
          <input id="odGhRepo" class="blora-input" name="gh_repo" required value="${esc(preRepo)}" placeholder="例如 BloretCrew/Blora-Agent" maxlength="255">
          <div class="oc-hint" style="margin:4px 0 0;">只有这个仓库里、你本人账号发表的触发评论，才会使用你上面选中的 Key 计费；其他人的评论不会花你的额度。</div>
        </div>
        <div class="oc-field" style="margin-top:12px;">
          <label class="oc-field__label" for="odGhLogin">你的 GitHub 用户名</label>
          <input id="odGhLogin" class="blora-input" name="github_username" ${linkedLogin ? `value="${esc(linkedLogin)}" readonly` : 'required placeholder="例如 octocat"'} maxlength="100" autocomplete="off">
          <div class="oc-hint" style="margin:4px 0 0;">${linkedLogin ? '已自动填入你账户绑定的 GitHub 账号。' : 'Blora 会按这个账号核对评论者身份，请填你自己的 GitHub 登录名。'}</div>
        </div>
        <input type="hidden" name="gh_workflow" value="${esc(preWorkflow)}">`;
  }
  const keyField = isGithubActionsClient
    ? apiKeys.rows.length
      ? `<div class="oc-field">
        <label class="oc-field__label" for="odApiKey">选择用于 GitHub Actions 计费的本人 API Key</label>
        <select id="odApiKey" name="api_key_id" class="blora-input oc-select" required>${keyOptions}</select>
        <div class="oc-hint" style="margin:4px 0 0;">模型调用与“切换模型”会使用该 Key 的服务端模型队列。</div>
      </div>${ghExtraFields}`
      : `<div class="blora-message" data-variant="danger" role="note">当前账户没有可用于网关对话的启用 API Key（需开启 gateway.chat 权限）。请先在控制台创建 API Key 后再授权。</div>`
    : '';
  return send(renderDeviceShell(`
    <div class="oc-client">
      <div class="oc-client__main">
        <span class="oc-client__icon"><img data-oauth-icon src="${esc(localClientLogo(client.logo_uri))}" width="28" height="28" alt=""></span>
        <div class="oc-client__meta">
          <span class="oc-client__name">${esc(client.name || row.client_id)}</span>
          <span class="oc-client__desc">${esc(deviceName)}</span>
        </div>
      </div>
      <span class="oc-client__code">
        <span class="oc-client__code-value">${esc(row.user_code)}</span>
        <button type="button" class="blora-button oc-copy-btn" data-copy-code="${esc(row.user_code)}" aria-label="复制用户码" title="复制用户码"><span data-fluent-icon="copy-16-regular" data-fluent-size="16" aria-hidden="true"></span></button>
      </span>
    </div>
    <ul class="oc-scopes">${renderScopeItems(scopes, esc)}</ul>
    <form method="post" action="/oauth/device/authorize" data-oauth-approval
      data-required="${stepUp.requiresStepUp(scopes.join(' '))}" data-methods="${verification.join(' ')}">
      ${keyField}
      <div data-oauth-verification></div>
      <input type="hidden" name="_csrf" value="${esc(csrfToken)}">
      <input type="hidden" name="user_code" value="${esc(row.user_code)}">
      <div class="oc-actions">
        <button type="submit" name="decision" value="approve" id="ocApproveBtn" class="blora-button oc-btn-approve" data-variant="primary" ${isGithubActionsClient && !apiKeys.rows.length ? 'disabled' : ''}>${isGithubActionsClient ? '授权并绑定仓库' : '同意授权'}</button>
        <button type="submit" name="decision" value="deny" class="blora-button oc-btn-deny" data-variant="outline">拒绝</button>
      </div>
    </form>
  `, '设备授权'));
});

router.post('/oauth/device/authorize', requireAuth, csrfProtection, asyncRoute(async (req, res) => {
  await ensureOAuthTables();
  const userCode = String(req.body?.user_code || '').toUpperCase();
  const decision = req.body?.decision;
  if (!/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(userCode) || !['approve', 'deny'].includes(decision)) return res.status(400).send('无效的设备授权请求');
  // 在开启数据库事务前解析仓库与 GitHub 用户名（可能需调用 GitHub API），避免持锁等待外网请求。
  let preparedBinding = null;
  if (decision === 'approve') {
    const preview = await pool.query(`SELECT client_id FROM oauth_device_codes
      WHERE user_code = $1 AND status = 'pending' AND expires_at > now()`, [userCode]);
    if (preview.rows[0]?.client_id === 'blora-github-actions') {
      try {
        preparedBinding = await ghBindings.prepareUserBinding(pool, req.session.user.id, {
          repository: req.body?.gh_repo,
          workflowPath: req.body?.gh_workflow,
          githubUsername: req.body?.github_username,
          apiKeyId: req.body?.api_key_id,
        });
      } catch (error) {
        const message = error.status ? error.message : 'GitHub 仓库绑定信息无效，请检查后重试';
        if (req.headers.accept === 'application/json') return res.status(error.status || 400).json({ error: message, code: error.code || 'binding_invalid' });
        return res.status(error.status || 400).type('text/plain').send(message);
      }
    }
  }
  const result = await withOAuthTransaction(async conn => {
    const found = await conn.query(`SELECT * FROM oauth_device_codes
      WHERE user_code = $1 AND status = 'pending' AND expires_at > now() FOR UPDATE`, [userCode]);
    const device = found.rows[0];
    if (!device) return found;
    const client = await oauthClients.resolveClient(conn, config, device.client_id);
    if (!client?.enabled) return { rowCount: 0 };
    const userId = req.session.user.id;
    let authorizationId = null;
    let apiKeyId = null;
    let scope = device.scope;
    if (decision === 'approve') {
      // OAuth 应用默认按应用级模型绑定路由，不再强制选择 API Key；
      // GitHub Actions 专用流程仍需绑定用于计费的本人 Key。
      const isGithubActionsClient = client.client_id === 'blora-github-actions';
      const requestedKey = req.body?.api_key_id;
      if (isGithubActionsClient || (requestedKey !== undefined && requestedKey !== null && requestedKey !== '')) {
        if (requestedKey === undefined || requestedKey === null || requestedKey === '') {
          if (isGithubActionsClient) {
            const keys = await conn.query(
              'SELECT 1 FROM api_keys WHERE user_id = $1 AND enabled = TRUE LIMIT 1',
              [userId]
            );
            if (keys.rows[0]) return { requiresKey: true };
          }
        } else {
          const numericKey = Number(requestedKey);
          if (!Number.isSafeInteger(numericKey) || numericKey < 1) return { invalidKey: true };
          const key = await conn.query(
            'SELECT id FROM api_keys WHERE id = $1 AND user_id = $2 AND enabled = TRUE',
            [numericKey, userId]
          );
          if (!key.rows[0]) return { invalidKey: true };
          apiKeyId = numericKey;
        }
      }
      await lockTokenPrincipal(conn, userId, device.client_id);
      const user = await authorizationUser(conn, userId, true);
      if (!user || !oauthClients.normalizeScopeRequest(device.scope, client)) return { rowCount: 0 };
      scope = accountScopes(device.scope, user).join(' ');
      if (!scope) return { rowCount: 0 };
      const proof = await stepUp.approveStepUp(conn, req, user, scope, deviceHash(device, scope));
      if (!proof.ok) return { proof };
      if (preparedBinding) {
        preparedBinding = { ...preparedBinding, keyId: apiKeyId };
        await ghBindings.persistUserBinding(conn, userId, preparedBinding);
      }
      authorizationId = await authorizeApplication(conn, userId, device.client_id, proof.method, device);
    }
    return conn.query(`UPDATE oauth_device_codes SET status = $2, user_id = $3, authorization_id = $4, scope = $5, api_key_id = $6
      WHERE user_code = $1 RETURNING client_id`,
    [userCode, decision === 'approve' ? 'approved' : 'denied', userId, authorizationId, scope, apiKeyId]);
  });
  if (result.proof) return approvalError(res, result.proof);
  if (result.invalidKey) return res.status(400).send('请选择属于当前账户且已启用的 API Key');
  if (result.requiresKey) return res.status(400).send('请选择用于模型路由的 API Key');
  if (!result.rowCount) return res.status(400).send('用户码无效、已过期或已使用');
  const approved = decision === 'approve';
  if (req.headers.accept === 'application/json') return res.json({ approved });
  return res.set('Cache-Control', 'no-store').send(renderDeviceResult({ approved }));
}));

router.post('/oauth/token', async (req, res) => {
  try {
    await ensureOAuthTables();
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(String(req.headers['content-type'] || ''))) {
      return sendTokenError(res, 'invalid_request', 'token requests must use application/x-www-form-urlencoded');
    }
    const p = req.body || {};
    const clientCredentials = oauthClients.clientCredentials(req, p);
    if (clientCredentials.basic && p.client_id && p.client_id !== clientCredentials.basic.clientId) return sendClientAuthError(res, null);
    if (p.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
      return await handleDeviceCodeGrant(p, req, res);
    }
    if (p.grant_type === 'authorization_code') {
      return await handleAuthorizationCodeGrant(p, req, res);
    }
    if (p.grant_type === 'refresh_token') {
      return await handleRefreshTokenGrant(p, req, res);
    }
    return sendTokenError(res, 'unsupported_grant_type');
  } catch (error) {
    Logger.error('[OAuth授权] token 处理失败:', error.message);
    return res.status(503).json({ error: 'temporarily_unavailable' });
  }
});

async function handleDeviceCodeGrant(p, req, res) {
  const credentials = oauthClients.clientCredentials(req, p);
  const clientId = String(credentials.clientId || '');
  const deviceCode = String(p.device_code || '');
  if (!clientId || !deviceCode) return sendTokenError(res, 'invalid_request', 'client_id and device_code are required');
  const client = await oauthClients.resolveClient(pool, config, clientId);
  if (!client || client.enabled === false || !oauthClients.authenticateClient(client, req, p)) return sendClientAuthError(res, client);

  const hash = sha256Hex(deviceCode);
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    await conn.query("SET LOCAL statement_timeout = '5s'");
    const result = await conn.query('SELECT * FROM oauth_device_codes WHERE device_code_hash = $1 FOR UPDATE', [hash]);
    const device = result.rows[0];
    if (!device || device.client_id !== clientId) {
      await conn.query('ROLLBACK');
      return sendTokenError(res, 'expired_token');
    }
    if (new Date(device.expires_at) <= new Date()) {
      await conn.query('UPDATE oauth_device_codes SET status = \'consumed\' WHERE device_code_hash = $1', [hash]);
      await conn.query('COMMIT');
      return sendTokenError(res, 'expired_token');
    }
    if (device.status === 'consumed') {
      await conn.query('ROLLBACK');
      return sendTokenError(res, 'invalid_grant');
    }
    const elapsedMs = device.last_polled_at ? Date.now() - new Date(device.last_polled_at).getTime() : Infinity;
    if (elapsedMs < device.interval_seconds * 1000) {
      const interval = Math.min(device.interval_seconds + 5, DEVICE_CODE_MAX_INTERVAL_SEC);
      await conn.query('UPDATE oauth_device_codes SET interval_seconds = $2, last_polled_at = now() WHERE device_code_hash = $1', [hash, interval]);
      await conn.query('COMMIT');
      return sendTokenError(res, 'slow_down');
    }
    await conn.query('UPDATE oauth_device_codes SET last_polled_at = now() WHERE device_code_hash = $1', [hash]);
    if (device.status === 'pending') {
      await conn.query('COMMIT');
      return sendTokenError(res, 'authorization_pending');
    }
    if (device.status === 'denied') {
      await conn.query('COMMIT');
      return sendTokenError(res, 'access_denied');
    }
    if (device.status !== 'approved' || !device.user_id) {
      await conn.query('ROLLBACK');
      return sendTokenError(res, 'invalid_grant');
    }
    let tokens;
    if (device.authorization_id != null) {
      await lockTokenPrincipal(conn, device.user_id, device.client_id);
      if (!(await activeApplication(conn, device))) {
        await conn.query('ROLLBACK');
        return sendTokenError(res, 'invalid_grant');
      }
      tokens = await issueTokenPair(conn, device);
    } else {
      const accessToken = randomToken();
      await conn.query(
        `INSERT INTO oauth_tokens (token_hash, user_id, api_key_id, client_id, scope, kind, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'access', now() + ($6 || ' seconds')::interval)`,
        [sha256Hex(accessToken), device.user_id, device.api_key_id, clientId, device.scope, String(ACCESS_TTL_SEC)]);
      tokens = { access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TTL_SEC,
        scope: device.scope, api_key_id: device.api_key_id ?? null };
    }
    await conn.query("UPDATE oauth_device_codes SET status = 'consumed' WHERE device_code_hash = $1", [hash]);
    await conn.query('COMMIT');
    return res.json(tokens);
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

async function handleAuthorizationCodeGrant(p, req, res) {
  const { code, code_verifier: verifier } = p;
  const credentials = oauthClients.clientCredentials(req, p);
  const clientId = credentials.clientId;
  const redirectUri = String(p.redirect_uri || '');
  if (!code || !clientId || !verifier || !redirectUri) {
    return sendTokenError(res, 'invalid_request', 'code / client_id / redirect_uri / code_verifier 均为必填');
  }

  const client = await oauthClients.resolveClient(pool, config, clientId);
  if (!client || client.enabled === false || !oauthClients.authenticateClient(client, req, p)) {
    return sendClientAuthError(res, client);
  }

  const codeHash = sha256Hex(String(code));
  const found = await pool.query(`SELECT * FROM oauth_auth_codes WHERE code = $1 OR code = $2`, [codeHash, String(code)]);
  const row = found.rows[0];
  if (!row || row.client_id !== clientId || row.redirect_uri !== redirectUri) {
    return sendTokenError(res, 'invalid_grant');
  }

  // 原子认领保证一次性：并发/重放只可能有一方成功
  // （先认领后验 PKCE：错误 verifier 也会烧掉 code，阻止对 challenge 的暴力枚举）
  const claim = await pool.query(`UPDATE oauth_auth_codes SET used = TRUE WHERE code = $1 AND used = FALSE RETURNING code`, [row.code]);
  if (claim.rowCount === 0) {
    Logger.warn(`[OAuth授权] code 重放被拒: client=${clientId}`);
    return sendTokenError(res, 'invalid_grant', '授权码已被使用或不存在');
  }

  if (new Date(row.expires_at) < new Date()) {
    return sendTokenError(res, 'invalid_grant', '授权码已过期');
  }
  if (!pkceMatches(verifier, row.code_challenge)) {
    Logger.warn(`[OAuth授权] PKCE 校验失败: client=${clientId}`);
    return sendTokenError(res, 'invalid_grant', 'PKCE 校验失败');
  }

  const tokens = await withOAuthTransaction(async conn => {
    await lockTokenPrincipal(conn, row.user_id, row.client_id);
    return await activeApplication(conn, row) ? issueTokenPair(conn, row) : null;
  });
  return tokens ? res.json(tokens) : sendTokenError(res, 'invalid_grant');
}

async function handleRefreshTokenGrant(p, req, res) {
  const presented = p.refresh_token;
  const credentials = oauthClients.clientCredentials(req, p);
  const clientId = credentials.clientId;
  if (credentials.basic && p.client_id && p.client_id !== credentials.basic.clientId) return sendClientAuthError(res, null);
  if (!presented || !clientId) {
    return sendTokenError(res, 'invalid_request', 'refresh_token / client_id 均为必填');
  }

  const client = await oauthClients.resolveClient(pool, config, clientId);
  if (client) {
    if (client.enabled === false || !oauthClients.authenticateClient(client, req, p)) {
      return sendClientAuthError(res, client);
    }
  } else {
    // 兼容注册表出现前签发的旧授权链；令牌本身仍是凭证。
    Logger.warn(`[OAuth授权] 未知客户端刷新令牌（兼容旧授权）: client=${clientId}`);
  }

  const hash = sha256Hex(String(presented));
  const found = await pool.query(`SELECT * FROM oauth_tokens WHERE token_hash = $1`, [hash]);
  const row = found.rows[0];
  if (!row || row.kind !== 'refresh' || row.client_id !== clientId || (!client && row.authorization_id != null)) {
    return sendTokenError(res, 'invalid_grant');
  }

  // 事务 + advisory lock 串行化同一 refresh 的并发使用，杜绝双花
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    await conn.query("SET LOCAL statement_timeout = '5s'");
    await lockTokenPrincipal(conn, row.user_id, row.client_id);
    await conn.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [hash]);

    const cur = await conn.query(`SELECT * FROM oauth_tokens WHERE id = $1 FOR UPDATE`, [row.id]);
    const fresh = cur.rows[0];

    if (!fresh || fresh.revoked || new Date(fresh.expires_at) < new Date()) {
      await conn.query('ROLLBACK');
      // 已吊销仍被出示 = 重放信号：吊销同链兜底
      if (fresh && fresh.revoked) {
        await revokeChain(fresh, '检测到 refresh 重用', conn);
      }
      return sendTokenError(res, 'invalid_grant', 'refresh_token 已失效');
    }

    // 消费判定只认「子代 refresh」：access 行虽也挂在 rotated_from 上（同批链接，
    // 供吊销链遍历覆盖每代 access），但不代表该 refresh 已被轮换消费
    const child = await conn.query(`SELECT id FROM oauth_tokens WHERE rotated_from = $1 AND kind = 'refresh' LIMIT 1`, [fresh.id]);
    if (child.rows.length > 0) {
      await conn.query('ROLLBACK');
      await revokeChain(fresh, '检测到 refresh 重用', conn); // 重用侦测：旧 refresh 第二次使用 → 全链吊销
      return sendTokenError(res, 'invalid_grant', 'refresh_token 已被使用，相关授权已全部吊销');
    }

    if (!(await activeApplication(conn, fresh))) {
      await conn.query('ROLLBACK');
      return sendTokenError(res, 'invalid_grant');
    }
    const account = fresh.authorization_id == null ? null : await authorizationUser(conn, fresh.user_id);
    const granted = new Set(fresh.authorization_id == null ? String(fresh.scope).split(/\s+/)
      : account ? accountScopes(fresh.scope, account).filter(scope => client.scopes.includes(scope)) : []);
    const requested = p.scope == null ? [...granted] : [...new Set(String(p.scope).trim().split(/\s+/))];
    if (!requested.length || !requested.every(scope => granted.has(scope))) {
      await conn.query('ROLLBACK');
      return sendTokenError(res, 'invalid_scope');
    }
    const tokens = await issueTokenPair(conn, fresh, fresh.id, requested.join(' '));
    await conn.query(`UPDATE oauth_tokens SET last_used_at = now() WHERE id = $1`, [fresh.id]);
    await conn.query('COMMIT');
    return res.json(tokens);
  } catch (err) {
    try { await conn.query('ROLLBACK'); } catch (e) { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }
}

// ---------- 授权管理：当前用户活跃授权链分组列表（控制台「授权管理」卡片数据源） ----------
// 每次同意授权产生一条以根 refresh 为起点的轮换链；按链分组，组内任一 token 存活即视为活跃
router.get('/oauth/me', requireAuth, (req, res) => {
  if (req.authActor?.type !== 'oauth_app') return res.status(401).json({ error: 'invalid_token' });
  const { id, username, isAdmin } = req.authUser;
  return res.json({ id, username, isAdmin, scopes: req.authActor.scopes, client_id: req.authActor.clientId });
});

router.get('/oauth/authorizations', requireAuth, async (req, res) => {
  try {
    await ensureOAuthTables();
    const r = await pool.query(
      `WITH RECURSIVE tree AS (
         SELECT id, rotated_from, kind, client_id, api_key_id, scope,
                expires_at, revoked, created_at, last_used_at,
                id AS root_id
           FROM oauth_tokens
          WHERE user_id = $1 AND authorization_id IS NULL AND kind = 'refresh' AND rotated_from IS NULL
         UNION ALL
         SELECT t.id, t.rotated_from, t.kind, t.client_id, t.api_key_id, t.scope,
                t.expires_at, t.revoked, t.created_at, t.last_used_at,
                tree.root_id
           FROM oauth_tokens t
           JOIN tree ON t.rotated_from = tree.id AND t.user_id = $1 AND t.client_id = tree.client_id
          WHERE t.authorization_id IS NULL
       ), g AS (
       SELECT root_id,
              max(client_id)  AS client_id,
              max(scope)      AS scope,
              max(api_key_id) AS api_key_id,
              min(created_at) AS authorized_at,
              max(last_used_at) FILTER (WHERE NOT revoked)                      AS last_used_at,
              max(expires_at)   FILTER (WHERE kind = 'refresh' AND NOT revoked)  AS refresh_expires_at
         FROM tree
        GROUP BY root_id
       HAVING count(*) FILTER (WHERE NOT revoked) > 0
     )
     SELECT g.*, ak.name AS api_key_name
       FROM g LEFT JOIN api_keys ak ON ak.id = g.api_key_id
      ORDER BY g.authorized_at DESC`,
      [(req.authUser || req.session.user).id]
    );

    const apps = await pool.query(`SELECT 'app:' || a.id AS root_id, a.client_id, a.created_at AS authorized_at,
      a.device_name, a.device_id, a.legacy_merged,
      string_agg(DISTINCT scopes.name, ' ') AS scope,
      max(t.last_used_at) AS last_used_at,
      max(t.expires_at) AS refresh_expires_at
      FROM oauth_authorizations a JOIN oauth_tokens t ON t.authorization_id = a.id
        AND NOT t.revoked AND t.expires_at > now()
        AND (t.kind = 'access' OR NOT EXISTS (SELECT 1 FROM oauth_tokens child WHERE child.rotated_from = t.id AND child.kind = 'refresh'))
      CROSS JOIN LATERAL regexp_split_to_table(t.scope, ' ') AS scopes(name)
      WHERE a.user_id = $1 AND a.revoked_at IS NULL GROUP BY a.id`, [(req.authUser || req.session.user).id]);
    r.rows.push(...apps.rows);
    r.rows.sort((a, b) => new Date(b.authorized_at) - new Date(a.authorized_at));
    const clientIds = [...new Set(r.rows.map((row) => row.client_id).filter(Boolean))];
    const clients = new Map(await Promise.all(clientIds.map(async (clientId) => {
      try {
        const client = await oauthClients.resolveClient(pool, config, clientId);
        return [clientId, client];
      } catch {
        return [clientId, null];
      }
    })));
    const authorizations = r.rows.map((row) => ({
      id: row.root_id,
      client_id: row.client_id,
      client_name: clients.get(row.client_id)?.name || row.client_id,
      logo_uri: clients.get(row.client_id)?.logo_uri || null,
      scope: row.scope || '',
      device_name: row.device_name || '',
      device_label: authorizationDeviceLabel(row),
      device_id: row.device_id || null,
      legacy_merged: row.legacy_merged === true,
      authorized_at: row.authorized_at,
      last_used_at: row.last_used_at,
      expires_at: row.refresh_expires_at,
      expired: !row.refresh_expires_at || new Date(row.refresh_expires_at) < new Date(),
    }));
    res.json({ ok: true, authorizations });
  } catch (err) {
    Logger.error('[OAuth授权] 查询授权列表失败:', err.message);
    res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ---------- 吊销指定授权链（该 refresh 及其派生的所有 access 全部标 revoked） ----------
router.post('/oauth/authorizations/revoke', requireAuth, async (req, res) => {
  try {
    await ensureOAuthTables();
    const idValue = String(req.body?.id || '');
    const appId = /^app:([1-9][0-9]{0,18})$/.exec(idValue)?.[1];
    if (appId && BigInt(appId) > 9223372036854775807n) return res.status(400).json({ ok: false, error: 'invalid id' });
    if (appId) {
      const userId = (req.authUser || req.session.user).id;
      const { revokeConnectors, disconnectConnectors } = require('../utils/agent-connector-authorization');
      const outcome = await withOAuthTransaction(async conn => {
        const found = await conn.query('SELECT client_id, legacy_merged FROM oauth_authorizations WHERE id = $1 AND user_id = $2', [appId, userId]);
        const app = found.rows[0];
        if (!app) return null;
        await lockTokenPrincipal(conn, userId, app.client_id);
        await conn.query('UPDATE oauth_authorizations SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [appId]);
        const connectorFilter = app.legacy_merged === true
          ? { clientId: app.client_id, userId }
          : { authorizationId: appId };
        if (app.legacy_merged === true) {
          await conn.query(`UPDATE oauth_tokens SET revoked = TRUE WHERE user_id = $1 AND client_id = $2
            AND NOT revoked`, [userId, app.client_id]);
          await conn.query(`UPDATE oauth_authorizations SET revoked_at = now()
            WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL`, [userId, app.client_id]);
        } else {
          await conn.query(`UPDATE oauth_tokens SET revoked = TRUE WHERE user_id = $1
            AND authorization_id = $2 AND NOT revoked`, [userId, appId]);
        }
        // 该 OAuth 授权自助注册的连接器一并撤销，并在提交后断开在线连接。
        const connectorIds = await revokeConnectors(conn, connectorFilter);
        return { connectorIds };
      });
      if (!outcome) return res.status(404).json({ ok: false, error: 'authorization not found' });
      await disconnectConnectors(outcome.connectorIds, 'authorization revoked');
      return res.json({ ok: true });
    }
    const id = idValue;
    if (!/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
      return res.status(400).json({ ok: false, error: 'invalid id' });
    }
    const found = await pool.query(
      `SELECT * FROM oauth_tokens WHERE id = $1 AND user_id = $2 AND authorization_id IS NULL`,
      [id, (req.authUser || req.session.user).id]
    );
    const row = found.rows[0];
    if (!row) {
      return res.status(404).json({ ok: false, error: 'authorization not found' });
    }
    await revokeChain(row, `用户 ${(req.authUser || req.session.user).username} 在控制台吊销授权`);
    res.json({ ok: true });
  } catch (err) {
    Logger.error('[OAuth授权] 吊销授权失败:', err.message);
    res.status(503).json({ ok: false, error: 'temporarily_unavailable' });
  }
});

// ---------- RFC 7009 风格吊销：未知 token 返回 200，撤销失败明确返回 503 ----------
router.post('/oauth/revoke', async (req, res) => {
  try {
    await ensureOAuthTables();
    const token = String((req.body || {}).token || '');
    if (token) {
      const found = await pool.query(`SELECT * FROM oauth_tokens WHERE token_hash = $1`, [sha256Hex(token)]);
      if (found.rows[0]) {
        await revokeChain(found.rows[0], 'RFC7009 吊销请求');
      }
    }
    res.status(200).json({ ok: true });
  } catch (err) {
    // RFC 7009 §2.2.1 permits 503 for a server failure. Do not claim a known
    // token was revoked when the bounded operation failed or timed out.
    Logger.error('[OAuth授权] revoke 处理失败:', err.message);
    res.status(503).json({ error: 'temporarily_unavailable' });
  }
});

// ---------- RFC 7591 动态客户端注册（供远程 MCP 等客户端零配置注册） ----------
router.post('/oauth/register', async (req, res) => {
  try {
    await ensureOAuthTables();
    const registerLimit = consumeRateLimit(`oauth-register:${req.ip || 'unknown'}`, AUTO_REGISTER_LIMIT, AUTO_REGISTER_WINDOW_MS);
    if (!registerLimit.allowed) {
      res.setHeader('Retry-After', Math.ceil(registerLimit.retryAfterMs / 1000));
      return res.status(429).json({ error: 'temporarily_unavailable', error_description: '客户端注册过于频繁，请稍后再试' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawName = String(body.client_name || 'CrewRouter MCP Client').trim().slice(0, 120) || 'CrewRouter MCP Client';
    const rawRedirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (rawRedirects.length === 0) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris 不能为空' });
    }
    const normalizedRedirects = oauthClients.normalizeRedirectUris(rawRedirects);
    if (!normalizedRedirects.ok) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: normalizedRedirects.error || '回调地址无效' });
    }
    const redirectUris = normalizedRedirects.value;
    if (!redirectUris.length) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: '缺少有效的回调地址' });
    }

    const authMethod = String(body.token_endpoint_auth_method || 'none').trim();
    if (!['none', 'client_secret_basic', 'client_secret_post'].includes(authMethod)) {
      return res.status(400).json({ error: 'invalid_client_metadata', error_description: '不支持的 token_endpoint_auth_method' });
    }
    const clientType = authMethod === 'none' ? 'public' : 'confidential';

    const requestedScopes = typeof body.scope === 'string' && body.scope.trim()
      ? body.scope.trim().split(/\s+/)
      : [...(oauthClients.CLI_SCOPES || [])];
    const validScopes = requestedScopes.filter((s) => Object.prototype.hasOwnProperty.call(oauthClients.SCOPE_DEFINITIONS, s));
    const scopes = validScopes.length ? [...new Set(validScopes)] : ['gateway:invoke', 'console:read'];

    const clientId = `mcp-${crypto.randomBytes(12).toString('hex')}`;
    const rawSecret = clientType === 'confidential' ? `mcs_${crypto.randomBytes(24).toString('hex')}` : null;
    const secretHash = rawSecret ? oauthClients.sha256Hex(rawSecret) : null;
    const secretHint = rawSecret ? `...${rawSecret.slice(-4)}` : null;

    await pool.query(
      `INSERT INTO oauth_clients
         (client_id, name, first_party, client_type, redirect_uris, scopes, allow_loopback_any_path, secret_hash, secret_hint, description, enabled)
       VALUES ($1, $2, FALSE, $3, $4::jsonb, $5::jsonb, FALSE, $6, $7, $8, TRUE)`,
      [
        clientId,
        rawName,
        clientType,
        JSON.stringify(redirectUris),
        JSON.stringify(scopes),
        secretHash,
        secretHint,
        '通过 RFC 7591 动态注册的 MCP 客户端',
      ]
    );

    const response = {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: rawName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: scopes.join(' '),
    };
    if (rawSecret) {
      response.client_secret = rawSecret;
      response.client_secret_expires_at = 0;
    }
    return res.status(201).json(response);
  } catch (err) {
    Logger.error('[OAuth注册] 动态注册失败:', err.message);
    return res.status(500).json({ error: 'server_error', error_description: '动态客户端注册失败' });
  }
});

// ---------- RFC 9728 受保护资源元数据（MCP 远程鉴权发现） ----------
function sendProtectedResourceMetadata(req, res) {
  const configuredIssuer = process.env.OAUTH_ISSUER || config.oauth?.issuer || config.app?.publicOrigin;
  let issuer;
  try {
    issuer = String(configuredIssuer || configIssuer(req)).replace(/\/+$/, '');
  } catch {
    return res.status(500).json({ error: 'server_error' });
  }
  if (!/^https:\/\/[^/?#@]+$/i.test(issuer) && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(issuer)) {
    return res.status(500).json({ error: 'server_error' });
  }
  res.set('Cache-Control', 'public, max-age=300');
  return res.json({
    resource: `${issuer}/mcp`,
    authorization_servers: [issuer],
    scopes_supported: Object.keys(oauthClients.SCOPE_DEFINITIONS),
    bearer_methods_supported: ['header'],
  });
}

router.get('/.well-known/oauth-protected-resource', sendProtectedResourceMetadata);
router.get('/.well-known/oauth-protected-resource/mcp', sendProtectedResourceMetadata);

// ---------- RFC 8414 元数据 ----------
router.get('/.well-known/oauth-authorization-server', (req, res) => {
  const configuredIssuer = process.env.OAUTH_ISSUER || config.oauth?.issuer || config.app?.publicOrigin;
  const issuer = String(configuredIssuer || configIssuer(req)).replace(/\/+$/, '');
  if (!/^https:\/\/[^/?#@]+$/i.test(issuer) && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(issuer)) return res.status(500).json({ error: 'server_error' });
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    device_authorization_endpoint: `${issuer}/oauth/device/code`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    revocation_endpoint: `${issuer}/oauth/revoke`,
    account_oauth_supported: true,
    scopes_supported: Object.keys(oauthClients.SCOPE_DEFINITIONS),
  });
});

function configIssuer(req) {
  const explicit = process.env.OAUTH_ISSUER || config.oauth?.issuer || config.app?.publicOrigin;
  if (explicit) return String(explicit).replace(/\/+$/, '');
  const host = String(req.get('host') || '').toLowerCase();
  if (!host || /[\r\n/@]/.test(host)) throw new Error('OAuth issuer must be configured behind an untrusted host boundary');
  return `${req.protocol}://${host}`;
}

module.exports = router;
module.exports.ensureOAuthTables = ensureOAuthTables;
module.exports.OAUTH_TOKEN_PREFIX = OAUTH_TOKEN_PREFIX;
