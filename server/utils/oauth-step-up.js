'use strict';

const { randomBytes } = require('node:crypto');
const { generateAuthenticationOptions, verifyAuthenticationResponse } = require('@simplewebauthn/server');
const { getWebAuthnConfig, normalizePasskeys, base64urlToBuffer } = require('./PassKey');
const { sha256Hex } = require('./key-hash');
const speakeasy = require('speakeasy');
const { HIGH_RISK_SCOPES } = require('./oauth-scopes');

function requiresStepUp(scope) {
  return scope.split(' ').some(s => HIGH_RISK_SCOPES.has(s));
}

function requestHash(request) {
  return sha256Hex(JSON.stringify(request));
}

function totpSecret(user) {
  let value = user.totp_secret;
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try { value = JSON.parse(value); } catch { value = { base32: value }; }
  }
  return user.two_factor_enabled === true && /^[A-Z2-7]+=*$/i.test(value?.base32 || '') ? value.base32 : '';
}

function passkeys(user) {
  return normalizePasskeys(user.passkeys).filter(key => key.credentialPublicKey);
}

function methods(user, scope) {
  return requiresStepUp(scope) ? [passkeys(user).length && 'passkey', totpSecret(user) && 'totp'].filter(Boolean) : [];
}

async function challengeOptions(conn, req, user, hash) {
  const keys = passkeys(user);
  if (!keys.length || !req.sessionID) return null;
  const { rpID } = getWebAuthnConfig(req);
  const options = await generateAuthenticationOptions({ rpID, userVerification: 'required',
    allowCredentials: keys.map(key => ({ id: key.credentialID, transports: key.transports })) });
  await storeChallenge(conn, req, user, hash, options.challenge);
  return options;
}

async function storeChallenge(conn, req, user, hash, challenge = randomBytes(32).toString('base64url')) {
  if (!req.sessionID) return null;
  await conn.query(`INSERT INTO oauth_approval_challenges (challenge, user_id, session_hash, request_hash, expires_at)
    VALUES ($1, $2, $3, $4, now() + interval '5 minutes')`, [challenge, user.id, sha256Hex(req.sessionID), hash]);
  return challenge;
}

async function approveStepUp(conn, req, user, scope, hash) {
  if (!requiresStepUp(scope)) return { ok: true, method: null };
  if (!req.sessionID || !methods(user, scope).length) return { ok: false };
  const attempt = await conn.query(`INSERT INTO oauth_approval_attempts (user_id, attempt_window, attempts)
    VALUES ($1, floor(extract(epoch FROM now()) / 300)::bigint, 1)
    ON CONFLICT (user_id, attempt_window) DO UPDATE SET attempts = oauth_approval_attempts.attempts + 1
    WHERE oauth_approval_attempts.attempts < 5 RETURNING attempts`, [user.id]);
  if (!attempt.rowCount) return { ok: false, limited: true };
  const { totp, passkey, challenge } = req.body || {};
  if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(challenge)) return { ok: false };
  const claimed = await conn.query(`DELETE FROM oauth_approval_challenges WHERE challenge = $1 AND user_id = $2
    AND session_hash = $3 AND request_hash = $4 AND expires_at > now() RETURNING challenge`,
  [challenge, user.id, sha256Hex(req.sessionID), hash]);
  if (!claimed.rowCount) return { ok: false };
  if (passkey) {
    const keys = normalizePasskeys(user.passkeys);
    const key = keys.find(item => item.credentialID === passkey.id && item.credentialPublicKey);
    if (!key) return { ok: false };
    const { origin, rpID } = getWebAuthnConfig(req);
    let result;
    try {
      result = await verifyAuthenticationResponse({ response: passkey, expectedChallenge: challenge,
        expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: key.credentialID, publicKey: new Uint8Array(base64urlToBuffer(key.credentialPublicKey)),
          counter: Number(key.counter || 0), transports: key.transports } });
    } catch { return { ok: false }; }
    if (!result.verified) return { ok: false };
    key.counter = result.authenticationInfo.newCounter;
    await conn.query('UPDATE users SET passkeys = $2::jsonb WHERE id = $1', [user.id, JSON.stringify(keys)]);
    return { ok: true, method: 'passkey' };
  }
  const secret = totpSecret(user);
  if (!secret || typeof totp !== 'string' || !/^\d{6}$/.test(totp)) return { ok: false };
  const time = Math.floor(Date.now() / 1000);
  const match = speakeasy.totp.verifyDelta({ secret, token: totp, encoding: 'base32', window: 1, time });
  if (!match) return { ok: false };
  const used = await conn.query(`INSERT INTO oauth_approval_totp (user_id, time_step) VALUES ($1, $2)
    ON CONFLICT DO NOTHING RETURNING user_id`, [user.id, Math.floor(time / 30) + match.delta]);
  return used.rowCount ? { ok: true, method: 'totp' } : { ok: false };
}

module.exports = { methods, requiresStepUp, requestHash, storeChallenge, challengeOptions, approveStepUp };
