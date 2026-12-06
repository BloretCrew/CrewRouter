'use strict';

const crypto = require('node:crypto');
const { ask, askSecret } = require('./input');

function randomPassword(length = 14) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

async function fetchSetupStatus(client) {
  return client.get('/api/setup/status', { auth: false });
}

/**
 * Execute CrewRouter OOBE setup against /api/setup/* endpoints.
 * Idempotent: skips steps that are already completed on the server.
 */
async function runRemoteSetup(client, options = {}) {
  const status = await fetchSetupStatus(client);
  if (status && status.dbReady === false) {
    throw new Error(status.error || '数据库尚未就绪，请稍后重试');
  }
  const needsEdition = Boolean(status && (status.needsEdition || !status.edition));
  const needsSetup = Boolean(status && status.needsSetup);
  if (!needsEdition && !needsSetup) {
    return {
      alreadyConfigured: true,
      edition: status.edition || null,
      authMode: status.authMode || null,
    };
  }

  const edition = options.edition === 'personal' ? 'personal' : 'team';
  const mode = options.mode === 'feishu' ? 'feishu' : 'passport';

  if (needsEdition) {
    await client.post('/api/setup/edition', {
      edition,
      confirmExisting: options.confirmExisting === true,
    }, { auth: false });
  }

  // Re-check authMode after edition setup; only post /setup/mode if unset.
  const afterEdition = needsEdition ? await fetchSetupStatus(client) : status;
  if (afterEdition && afterEdition.needsSetup && !afterEdition.authMode) {
    await client.post('/api/setup/mode', { mode }, { auth: false });
  }

  // Create initial admin account if setup_complete is still missing.
  const latest = await fetchSetupStatus(client);
  if (latest && latest.needsSetup) {
    const username = String(options.username || '').trim();
    const email = String(options.email || '').trim();
    const password = String(options.password || '');
    if (!username) throw new Error('管理员用户名不能为空');
    if (!email || !email.includes('@')) throw new Error('请提供有效的管理员邮箱');
    if (password.length < 6) throw new Error('管理员密码至少 6 位');

    await client.post('/api/setup/admin', {
      username,
      email,
      password,
    }, { auth: false });
  }

  return {
    alreadyConfigured: false,
    edition: (latest && latest.edition) || edition,
    authMode: (latest && latest.authMode) || mode,
    username: options.username ? String(options.username).trim() : null,
  };
}

/**
 * Collect OOBE options interactively in a terminal, or apply defaults when yes=true.
 */
async function collectCliSetupOptions(options = {}, io = {}) {
  const input = io.input || process.stdin;
  const output = io.output || process.stdout;
  const yes = options.yes === true;

  let edition = options.edition || '';
  if (!['personal', 'team'].includes(edition)) {
    if (yes) {
      edition = 'team';
    } else {
      const answer = (await ask('选择实例版本 [1=团队版 team (默认), 2=个人版 personal]: ', { input, output })).trim().toLowerCase();
      edition = (answer === '2' || answer === 'personal') ? 'personal' : 'team';
    }
  }

  let mode = options.mode || 'passport';
  if (!['passport', 'feishu'].includes(mode)) mode = 'passport';

  let username = String(options.username || '').trim();
  if (!username) {
    if (yes) username = 'admin';
    else {
      const answer = (await ask('管理员用户名 (默认 admin): ', { input, output })).trim();
      username = answer || 'admin';
    }
  }

  let email = String(options.email || '').trim();
  if (!email) {
    if (yes) email = 'admin@crewrouter.local';
    else {
      const answer = (await ask('管理员邮箱 (默认 admin@crewrouter.local): ', { input, output })).trim();
      email = answer || 'admin@crewrouter.local';
    }
  }

  let password = String(options.password || '');
  let generatedPassword = false;
  if (!password) {
    if (yes) {
      password = randomPassword(14);
      generatedPassword = true;
    } else {
      for (;;) {
        const first = await askSecret('管理员密码（至少 6 位，留空自动生成）: ', { input, output });
        if (!first) {
          password = randomPassword(14);
          generatedPassword = true;
          break;
        }
        if (first.length < 6) {
          output.write('密码至少需要 6 位，请重新输入。\n');
          continue;
        }
        const second = await askSecret('再次确认密码: ', { input, output });
        if (first !== second) {
          output.write('两次输入的密码不一致，请重新输入。\n');
          continue;
        }
        password = first;
        break;
      }
    }
  }

  return {
    edition,
    mode,
    username,
    email,
    password,
    generatedPassword,
    confirmExisting: options.confirmExisting === true,
  };
}

module.exports = {
  randomPassword,
  fetchSetupStatus,
  runRemoteSetup,
  collectCliSetupOptions,
};
