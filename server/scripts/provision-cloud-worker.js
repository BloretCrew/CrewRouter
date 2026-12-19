#!/usr/bin/env node
'use strict';

// Provision a cloud agent worker for a CrewRouter user without a browser
// session. Writes the scoped model credentials and the one-time connector
// pairing code to root-only files; never prints either secret.
//
// Usage:
//   node server/scripts/provision-cloud-worker.js \
//     --user-id 1 \
//     --provider-out /root/.config/blora/cloud-agent-crewrouter.json \
//     --code-out /root/.config/blora/cloud-agent-pairing-code

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { pool } = require('../models/database');
const { defaultPermissions } = require('../utils/api-key-permissions');
const { pairingCode, sha256 } = require('../utils/agent-connector-security');

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function writeSecret(file, value) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, value, { mode: 0o600 });
  try { fs.chmodSync(target, 0o600); } catch (_) {}
  return target;
}

async function main() {
  const userId = Number(arg('user-id', '1'));
  const name = arg('name', '云端沙箱').trim();
  const baseUrl = arg('base-url', process.env.CR_PUBLIC_ORIGIN || 'https://router.bloret.net').replace(/\/+$/, '');
  const providerOut = arg('provider-out');
  const codeOut = arg('code-out');

  if (!Number.isSafeInteger(userId) || userId < 1) throw new Error('user-id is invalid');
  if (!name || Buffer.byteLength(name, 'utf8') > 100) throw new Error('name is invalid');
  if (!/^https?:\/\/[^/]+/.test(baseUrl)) throw new Error('base-url is invalid');
  if (!providerOut || !codeOut) throw new Error('--provider-out and --code-out are required');

  const user = await pool.query('SELECT id, username FROM users WHERE id = $1', [userId]);
  if (!user.rows[0]) throw new Error(`user ${userId} does not exist`);

  const rawKey = `sk-${crypto.randomBytes(24).toString('hex')}`;
  const { encryptApiKeySecret } = require('../utils/api-key-secret');
  const keyId = await pool.query(
    `INSERT INTO api_keys
       (user_id, key_hash, key_prefix, name, permissions, custom_model_name, key_encrypted)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'claude-fable-5', $6)
     RETURNING id`,
    [userId, sha256(rawKey), rawKey.slice(0, 12), 'Cloud Agent Worker', JSON.stringify(defaultPermissions()), encryptApiKeySecret(rawKey)]
  );

  const providerFile = writeSecret(providerOut, JSON.stringify({
    base_url: baseUrl,
    api_key: rawKey,
    key_id: String(keyId.rows[0].id),
  }, null, 2) + '\n');

  const code = pairingCode();
  const pairing = await pool.query(
    `INSERT INTO agent_connector_pairings (user_id, code_hash, expires_at, name, purpose)
     VALUES ($1, $2, now() + interval '10 minutes', $3, 'pair')
     RETURNING id`,
    [userId, sha256(code), name]
  );
  const codeFile = writeSecret(codeOut, `${code}\n`);

  console.log(JSON.stringify({
    userId,
    username: user.rows[0].username,
    connectorName: name,
    apiKeyId: keyId.rows[0].id,
    apiKeyPrefix: rawKey.slice(0, 12),
    pairingId: pairing.rows[0].id,
    expiresInMinutes: 10,
    providerFile,
    codeFile,
  }, null, 2));
}

main()
  .catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(() => pool.end().catch(() => {}));
