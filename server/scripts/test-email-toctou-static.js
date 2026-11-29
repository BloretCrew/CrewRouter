'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const identity = require('../utils/user-identity');
assert.strictEqual(identity.normalizeEmail('  User@Example.COM '), 'user@example.com');
assert.strictEqual(identity.normalizeEmail(undefined), undefined);
assert.strictEqual(identity.normalizeEmail(null), null);
assert.strictEqual(identity.normalizeEmail('   '), null);
for (const value of [123, true, {}, [], 10n]) {
  assert.throws(() => identity.normalizeEmail(value), error => error.code === 'invalid_email' && error instanceof TypeError);
}
assert.throws(() => identity.normalizeEmail('invalid'), error => error.code === 'invalid_email');
assert.strictEqual(identity.isUniqueViolation({ code: '23505' }), true);
assert.strictEqual(identity.isUniqueViolation({ code: '23503' }), false);

const paths = {
  'routes/setup.js': { writes: /INSERT INTO users[\s\S]*email/, catches: /isUniqueViolation\(error\)/ },
  'routes/admin.js': { writes: /UPDATE users SET \$\{sets\.join\('\, '\)\}/, catches: /isUniqueViolation\(error\)/ },
  'routes/user.js': { writes: /UPDATE users SET \$\{sets\.join\('\, '\)\}/, catches: /isUniqueViolation\(error\)/ },
  'routes/passport-auth.js': { writes: /INSERT INTO users[\s\S]*email/, catches: /isUniqueViolation\(error\)/ },
  'routes/feishu.js': { writes: /INSERT INTO users[\s\S]*email|UPDATE users SET[^\n]*email/, catches: /isUniqueViolation\(error\)/ },
};
for (const [file, contract] of Object.entries(paths)) {
  const source = file === 'routes/admin.js' || file === 'routes/user.js'
    ? require('./test-support/router-source').read(file)
    : read(file);
  assert.match(source, /normalizeEmail/, `${file} must use shared email normalizer`);
  assert.match(source, contract.writes, `${file} must cover its user email-related path`);
  assert.match(source, contract.catches, `${file} must catch PostgreSQL 23505`);
  assert.ok(!/email\.toLowerCase\(\)\.trim\(\)/.test(source), `${file} has an unshared normalizer`);
}

const init = read('scripts/init-db.js');
const migration = require('./test-support/migration-source').source;
for (const source of [init, migration]) {
  assert.match(source, /CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique/);
  assert.match(source, /ON users \(LOWER\(email\)\) WHERE email IS NOT NULL/);
  assert.match(source, /CREATE UNIQUE INDEX IF NOT EXISTS users_github_id_unique/);
  assert.match(source, /ON users \(github_id\) WHERE github_id IS NOT NULL/);
  assert.match(source, /CREATE UNIQUE INDEX IF NOT EXISTS users_feishu_open_id_unique/);
  assert.match(source, /ON users \(feishu_open_id\) WHERE feishu_open_id IS NOT NULL/);
}
assert.match(init, /LOWER\(BTRIM\(email\)\)[\s\S]*?ROW_NUMBER\(\) OVER \(PARTITION BY LOWER\(BTRIM\(email\)\) ORDER BY id\)/);
assert.match(init, /SET email = LOWER\(BTRIM\(email\)\)/);
assert.match(init, /SET email = NULL WHERE email IS NOT NULL AND BTRIM\(email\) = ''/);
assert.ok(init.indexOf('LOWER(BTRIM(email))') < init.indexOf('users_email_lower_unique'), 'init-db must clean and normalize historical emails before creating the unique index');
const passport = read('routes/passport-auth.js');
const feishu = read('routes/feishu.js');
assert.ok(!/emailCheck|SELECT 1 FROM users WHERE LOWER\(email\)/.test(passport), 'Passport must not pre-check email before INSERT');
assert.ok(!/const raced = await pool\.query/.test(feishu), 'Feishu must not recover a raced INSERT by SELECT');
const passkey = read('routes/passkey.js');
assert.match(passkey, /不(?:创建或修改|写入) users\.email/, 'Passkey email non-write behavior must be documented');
const auth = read('routes/auth.js');
assert.match(auth, /不写入 users\.email/, 'password email non-write behavior must be documented');
const github = read('routes/oauth-github.js');
assert.match(github, /res\.status\(410\)\.json/, 'retired GitHub login must return Gone');
assert.deepStrictEqual(
  [...github.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(match => match[1]),
  ['express'],
  'retired GitHub login must not import database, config or network clients'
);
assert.ok(!/UPDATE users|INSERT INTO users|pool\.query|fetch\(/.test(github), 'retired GitHub login must not mutate identities or exchange codes');
console.log('email TOCTOU normalization, unique-index, conflict handling, and path contracts passed');
