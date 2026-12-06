'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  DEFAULT_PORT,
  normalizePort,
  ensureLocalProfile,
  loadServiceState,
  saveServiceState,
} = require('../config');
const {
  DEFAULT_IMAGE,
  defaultDeployDir,
  detectLanIp,
  detectDocker,
  parseEnvFile,
  writeDeployFiles,
  runCompose,
} = require('../docker');
const { probeHealth, portFree, sleep } = require('../service');
const { CliClient } = require('../client');
const { loginPassword } = require('../auth');
const { persistClientSession } = require('../context');
const { runRemoteSetup, collectCliSetupOptions } = require('../setup');
const { ask, confirm } = require('../input');
const { printJson, success } = require('../output');
const { bold, green, yellow, dim, cyan } = require('../format');

async function findAvailablePort(startPort, maxTries = 20, checkFree = portFree) {
  let port = normalizePort(startPort, DEFAULT_PORT);
  for (let i = 0; i < maxTries; i++) {
    if (await checkFree('0.0.0.0', port)) return port;
    port++;
  }
  throw new Error(`从端口 ${startPort} 起连续 ${maxTries} 个端口均被占用，请通过 --port 指定可用端口`);
}

function tryInstallDocker({ mirror = false, run = spawnSync } = {}) {
  const args = ['-fsSL', 'https://get.docker.com', '-o', '/tmp/get-docker.sh'];
  const dl = run('curl', args, { stdio: 'inherit', timeout: 60000 });
  if (dl.error || dl.status !== 0) {
    throw new Error('下载 Docker 安装脚本失败，请检查网络连接或手动安装 Docker：https://docs.docker.com/engine/install/');
  }
  const shArgs = ['/tmp/get-docker.sh'];
  if (mirror) shArgs.push('--mirror', 'Aliyun');
  const install = run('sh', shArgs, { stdio: 'inherit', timeout: 300000 });
  try { fs.unlinkSync('/tmp/get-docker.sh'); } catch (_) {}
  if (install.error || install.status !== 0) {
    throw new Error('Docker 自动安装失败，请手动安装后重试。');
  }
  run('systemctl', ['enable', '--now', 'docker'], { stdio: 'ignore', timeout: 15000 });
}

/**
 * Core server deployment workflow shared by `cr deploy` and the TUI wizard.
 */
async function deployService(options = {}, deps = {}) {
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const checkDocker = deps.detectDocker || detectDocker;
  const checkPortFree = deps.portFree || portFree;
  const compose = deps.runCompose || runCompose;
  const probe = deps.probeHealth || probeHealth;
  const writeFiles = deps.writeDeployFiles || writeDeployFiles;

  onProgress({ stage: 'check-docker', message: '检查 Docker 环境…' });
  const docker = checkDocker();
  if (!docker.installed || !docker.daemonRunning || !docker.composeCmd) {
    throw Object.assign(new Error(docker.error || 'Docker 环境未就绪'), {
      code: 'DOCKER_UNAVAILABLE',
      docker,
    });
  }

  const deployDir = path.resolve(options.dir || defaultDeployDir());
  const requestedPort = normalizePort(options.port, DEFAULT_PORT);
  const existingState = loadServiceState();
  const reusingSamePort = existingState
    && existingState.runtime === 'docker'
    && existingState.deployDir === deployDir
    && existingState.port === requestedPort;

  let port = requestedPort;
  if (!reusingSamePort) {
    if (options.autoPort) {
      port = await findAvailablePort(requestedPort, 20, checkPortFree);
    } else if (!(await checkPortFree('0.0.0.0', requestedPort))) {
      throw Object.assign(new Error(`端口 ${requestedPort} 已被占用，请使用 --port 指定其他端口`), { code: 'PORT_IN_USE' });
    }
  }

  const domain = String(options.domain || '').trim();
  const lanIp = detectLanIp();
  const host = String(options.host || domain || lanIp || 'localhost').trim();
  const image = String(options.image || process.env.CR_IMAGE || DEFAULT_IMAGE).trim();

  onProgress({ stage: 'write-config', message: `生成部署配置（${deployDir}）…` });
  const files = writeFiles(deployDir, {
    port,
    host,
    domain,
    image,
    dbName: options.dbName,
    dbUser: options.dbUser,
    dbPassword: options.dbPassword,
  });

  if (options.noPull !== true) {
    onProgress({ stage: 'pull', message: '拉取最新 Docker 镜像（首次可能耗时 1-3 分钟）…' });
    compose(docker.composeCmd, deployDir, ['pull'], { stdio: options.stdio || 'pipe', timeout: 600000 });
  }

  onProgress({ stage: 'up', message: '启动 CrewRouter 与 PostgreSQL 容器…' });
  compose(docker.composeCmd, deployDir, ['up', '-d', '--remove-orphans'], { stdio: options.stdio || 'pipe', timeout: 180000 });

  const localUrl = `http://127.0.0.1:${port}`;
  const publicUrl = domain ? `https://${domain}` : `http://${host}:${port}`;

  saveServiceState({
    runtime: 'docker',
    deployDir,
    host: '127.0.0.1',
    port,
    baseUrl: localUrl,
    publicUrl,
    domain: domain || null,
    image,
    startedAt: Date.now(),
    stoppedAt: null,
  });
  ensureLocalProfile({ host: '127.0.0.1', port, makeCurrent: true });

  onProgress({ stage: 'health', message: '等待数据库迁移与服务就绪…' });
  const timeoutMs = Number(options.timeoutMs) || 90000;
  const deadline = Date.now() + timeoutMs;
  let health = null;
  while (Date.now() < deadline) {
    health = await probe(localUrl, { timeoutMs: 2000 });
    if (health.ok && (!health.setup || health.setup.dbReady !== false)) {
      break;
    }
    await sleep(1000, deps.timers);
  }
  if (!health || !health.ok) {
    throw new Error(`服务在 ${Math.round(timeoutMs / 1000)} 秒内未就绪；请执行 cr logs 查看容器日志`);
  }

  onProgress({ stage: 'ready', message: '服务已就绪' });
  return {
    runtime: 'docker',
    deployDir,
    files,
    port,
    host,
    domain: domain || null,
    localUrl,
    publicUrl,
    health,
  };
}

async function deployCommand(args, { json = false } = {}) {
  const yes = args.yes === true;
  const interactive = !yes && !json && process.stdin.isTTY && process.stdout.isTTY;

  let docker = detectDocker();
  if (!docker.installed) {
    if (interactive && await confirm('未检测到 Docker，是否自动安装 Docker？', { defaultValue: true })) {
      console.log(dim('正在安装 Docker…'));
      tryInstallDocker({ mirror: args.mirror === true });
      docker = detectDocker();
    }
  }
  if (!docker.installed || !docker.daemonRunning || !docker.composeCmd) {
    throw new Error(docker.error || 'Docker 环境未就绪');
  }

  let port = args.port ? normalizePort(args.port, DEFAULT_PORT) : DEFAULT_PORT;
  let domain = args.domain ? String(args.domain).trim() : '';
  let dir = args.dir ? path.resolve(args.dir) : defaultDeployDir();

  if (interactive) {
    if (!args.port) {
      const portAnswer = (await ask(`服务端口 (默认 ${port}): `)).trim();
      if (portAnswer) port = normalizePort(portAnswer, port);
    }
    if (!args.domain) {
      domain = (await ask('绑定域名（可选，填写将自动启用 Caddy HTTPS，留空直接用 IP 访问）: ')).trim();
    }
  }

  if (!json) console.log(bold('开始部署 CrewRouter 服务器…'));
  const result = await deployService({
    dir,
    port,
    host: args.host,
    domain,
    image: args.image,
    autoPort: yes && !args.port,
    noPull: args['no-pull'] === true,
    stdio: json ? 'pipe' : 'inherit',
    onProgress: ({ message }) => {
      if (!json) console.log(dim(`• ${message}`));
    },
  });

  let setupResult = null;
  const needsSetup = result.health && result.health.setup && (result.health.setup.needsSetup || result.health.setup.needsEdition);
  if (needsSetup && args['no-setup'] !== true) {
    if (!json) console.log(bold('\n初始化管理员账号：'));
    const setupOpts = await collectCliSetupOptions({
      yes: yes || Boolean(args['admin-pass'] || args['admin-user']),
      edition: args.edition,
      mode: args['auth-mode'] || 'passport',
      username: args['admin-user'],
      email: args['admin-email'],
      password: args['admin-pass'],
    });
    const client = new CliClient({ baseUrl: result.localUrl });
    setupResult = await runRemoteSetup(client, setupOpts);
    setupResult.generatedPassword = setupOpts.generatedPassword;
    setupResult.password = setupOpts.password;

    try {
      const loginRes = await loginPassword(client, {
        username: setupOpts.username,
        password: setupOpts.password,
      });
      if (!loginRes.twoFactorRequired) {
        persistClientSession({ profileName: 'local', target: { baseUrl: result.localUrl } }, client);
      }
    } catch (_) { /* session persistence is best-effort */ }
  }

  if (json) {
    printJson(success('deploy', {
      ...result,
      setup: setupResult ? {
        completed: true,
        edition: setupResult.edition,
        username: setupResult.username,
      } : null,
    }));
    return 0;
  }

  console.log('');
  console.log(green(bold('✓ CrewRouter 部署完成！')));
  console.log(`访问地址：${cyan(result.publicUrl)}`);
  if (result.publicUrl !== result.localUrl) {
    console.log(`本机地址：${dim(result.localUrl)}`);
  }
  console.log(`部署目录：${dim(result.deployDir)}`);
  if (setupResult && !setupResult.alreadyConfigured) {
    console.log(`管理员账号：${bold(setupResult.username)}`);
    if (setupResult.generatedPassword) {
      console.log(`管理员密码：${yellow(bold(setupResult.password))} ${dim('（请妥善保存）')}`);
    }
  }
  console.log('');
  console.log(yellow(`提示：如从外部访问，请确保服务器防火墙与云厂商安全组已放行端口 ${result.domain ? '80, 443' : result.port}。`));
  console.log(dim('常用命令：cr（打开 TUI） · cr status · cr logs -f · cr upgrade · cr backup'));
  return 0;
}

function resolveExistingDeployDir(args = {}) {
  if (args.dir) return path.resolve(args.dir);
  const state = loadServiceState();
  if (state && state.deployDir) return state.deployDir;
  return defaultDeployDir();
}

async function upgradeCommand(args, { json = false } = {}) {
  const deployDir = resolveExistingDeployDir(args);
  if (!fs.existsSync(path.join(deployDir, 'docker-compose.yml'))) {
    throw new Error(`未在 ${deployDir} 找到 docker-compose.yml，请先执行 cr deploy 或传入 --dir`);
  }
  const docker = detectDocker();
  if (!docker.composeCmd) throw new Error(docker.error || 'Docker Compose 不可用');

  if (!json) console.log(dim(`正在升级 ${deployDir} 中的 CrewRouter…`));
  runCompose(docker.composeCmd, deployDir, ['pull'], { stdio: json ? 'pipe' : 'inherit', timeout: 600000 });
  runCompose(docker.composeCmd, deployDir, ['up', '-d', '--remove-orphans'], { stdio: json ? 'pipe' : 'inherit', timeout: 180000 });

  const state = loadServiceState();
  const env = parseEnvFile(path.join(deployDir, '.env'));
  const port = (state && state.port) || normalizePort(env.CR_APP_PORT, DEFAULT_PORT);
  const baseUrl = `http://127.0.0.1:${port}`;

  let health = null;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    health = await probeHealth(baseUrl, { timeoutMs: 2000 });
    if (health.ok) break;
    await sleep(1000);
  }

  if (json) {
    printJson(success('upgrade', { deployDir, baseUrl, health }));
    return 0;
  }
  console.log(green(`✓ 升级完成${health && health.version ? `（当前版本 ${health.version.version}）` : ''}。`));
  return 0;
}

async function backupCommand(args, { json = false } = {}) {
  const deployDir = resolveExistingDeployDir(args);
  if (!fs.existsSync(path.join(deployDir, 'docker-compose.yml'))) {
    throw new Error(`未在 ${deployDir} 找到 docker-compose.yml，请先执行 cr deploy 或传入 --dir`);
  }
  const docker = detectDocker();
  if (!docker.composeCmd) throw new Error(docker.error || 'Docker Compose 不可用');

  const env = parseEnvFile(path.join(deployDir, '.env'));
  const dbUser = env.CR_DB_USER || 'crewrouter';
  const dbName = env.CR_DB_NAME || 'crewrouter';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.resolve(args.out || process.cwd());
  fs.mkdirSync(outDir, { recursive: true });
  const sqlFile = path.join(outDir, `crewrouter-db-${stamp}.sql`);
  const envBackupFile = path.join(outDir, `crewrouter-env-${stamp}.bak`);

  const dump = runCompose(docker.composeCmd, deployDir, ['exec', '-T', 'postgres', 'pg_dump', '-U', dbUser, dbName], {
    stdio: 'pipe',
    timeout: 180000,
  });
  fs.writeFileSync(sqlFile, dump.stdout || '', { mode: 0o600 });
  if (fs.existsSync(path.join(deployDir, '.env'))) {
    fs.copyFileSync(path.join(deployDir, '.env'), envBackupFile);
    try { fs.chmodSync(envBackupFile, 0o600); } catch (_) {}
  }

  if (json) {
    printJson(success('backup', { deployDir, sqlFile, envBackupFile: fs.existsSync(envBackupFile) ? envBackupFile : null }));
    return 0;
  }
  console.log(green('✓ 备份完成：'));
  console.log(`数据库：${sqlFile}`);
  if (fs.existsSync(envBackupFile)) console.log(`配置：${envBackupFile}`);
  return 0;
}

module.exports = {
  findAvailablePort,
  deployService,
  deployCommand,
  upgradeCommand,
  backupCommand,
};
