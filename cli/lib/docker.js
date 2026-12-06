'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, spawn } = require('node:child_process');

const DEFAULT_IMAGE = 'detritalw/crewrouter:latest';

function defaultDeployDir() {
  if (process.env.CR_DEPLOY_DIR) return path.resolve(process.env.CR_DEPLOY_DIR);
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return '/opt/crewrouter';
  }
  return path.join(os.homedir(), '.local', 'share', 'crewrouter');
}

function detectLanIp() {
  try {
    const nets = os.networkInterfaces();
    for (const entries of Object.values(nets)) {
      if (!Array.isArray(entries)) continue;
      for (const info of entries) {
        if (info && info.family === 'IPv4' && !info.internal && info.address) {
          return info.address;
        }
      }
    }
  } catch (_) { /* ignore */ }
  return '127.0.0.1';
}

function detectDocker({ run = spawnSync } = {}) {
  const version = run('docker', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (version.error || version.status !== 0) {
    return {
      installed: false,
      daemonRunning: false,
      composeCmd: null,
      composeLabel: '',
      error: '未检测到 Docker。请先安装 Docker，或使用 install.sh 一键安装。',
    };
  }

  const info = run('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 8000 });
  if (info.error || info.status !== 0) {
    const stderr = String(info.stderr || info.error?.message || '').trim();
    return {
      installed: true,
      daemonRunning: false,
      composeCmd: null,
      composeLabel: '',
      error: stderr.includes('permission denied')
        ? '当前用户无权限访问 Docker，请执行 sudo usermod -aG docker $USER 后重新登录，或使用 sudo 运行。'
        : `Docker 服务未运行：${stderr || '请先启动 dockerd'}`,
    };
  }

  const v2 = run('docker', ['compose', 'version'], { encoding: 'utf8', timeout: 5000 });
  if (!v2.error && v2.status === 0) {
    return {
      installed: true,
      daemonRunning: true,
      composeCmd: ['docker', 'compose'],
      composeLabel: 'docker compose',
      serverVersion: String(info.stdout || '').trim(),
      error: '',
    };
  }

  const v1 = run('docker-compose', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (!v1.error && v1.status === 0) {
    return {
      installed: true,
      daemonRunning: true,
      composeCmd: ['docker-compose'],
      composeLabel: 'docker-compose',
      serverVersion: String(info.stdout || '').trim(),
      error: '',
    };
  }

  return {
    installed: true,
    daemonRunning: true,
    composeCmd: null,
    composeLabel: '',
    error: '未检测到 docker compose 插件或 docker-compose 命令。',
  };
}

function renderComposeYaml({ image = DEFAULT_IMAGE, enableCaddy = false } = {}) {
  const portBinding = enableCaddy
    ? '127.0.0.1:${CR_APP_PORT:-20003}:20003'
    : '${CR_APP_PORT:-20003}:20003';

  const caddyBlock = enableCaddy ? `
  caddy:
    image: caddy:2-alpine
    container_name: crewrouter-caddy
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - crewrouter-caddy-data:/data
      - crewrouter-caddy-config:/config
    depends_on:
      - crewrouter
    networks:
      - crewrouter-net
` : '';

  const caddyVolumes = enableCaddy ? `  crewrouter-caddy-data:
    driver: local
  crewrouter-caddy-config:
    driver: local
` : '';

  return `# CrewRouter 服务器部署配置（由 cr deploy 生成）
services:
  crewrouter:
    image: ${image}
    container_name: crewrouter
    restart: unless-stopped
    ports:
      - "${portBinding}"
    environment:
      CR_APP_PORT: "20003"
      CR_APP_HOST: "\${CR_APP_HOST:-localhost}"
      CR_SESSION_SECRET: "\${CR_SESSION_SECRET}"
      CR_DB_HOST: postgres
      CR_DB_PORT: "5432"
      CR_DB_NAME: "\${CR_DB_NAME:-crewrouter}"
      CR_DB_USER: "\${CR_DB_USER:-crewrouter}"
      CR_DB_PASSWORD: "\${CR_DB_PASSWORD}"
      CR_EMAIL_ADDRESS: "\${CR_EMAIL_ADDRESS:-}"
      CR_EMAIL_PASSWORD: "\${CR_EMAIL_PASSWORD:-}"
      CR_SMTP_HOST: "\${CR_SMTP_HOST:-}"
      CR_SMTP_PORT: "\${CR_SMTP_PORT:-465}"
      CR_SMTP_SSL: "\${CR_SMTP_SSL:-true}"
      CR_FEISHU_APP_ID: "\${CR_FEISHU_APP_ID:-}"
      CR_FEISHU_APP_SECRET: "\${CR_FEISHU_APP_SECRET:-}"
      CR_FEISHU_TENANT_KEY: "\${CR_FEISHU_TENANT_KEY:-}"
      CR_GITHUB_CLIENT_ID: "\${CR_GITHUB_CLIENT_ID:-}"
      CR_GITHUB_CLIENT_SECRET: "\${CR_GITHUB_CLIENT_SECRET:-}"
      CR_GITHUB_REDIRECT_URI: "\${CR_GITHUB_REDIRECT_URI:-}"
    volumes:
      - crewrouter-logs:/app/log
    depends_on:
      postgres:
        condition: service_healthy
    networks:
      - crewrouter-net

  postgres:
    image: postgres:16-alpine
    container_name: crewrouter-db
    restart: unless-stopped
    environment:
      POSTGRES_DB: "\${CR_DB_NAME:-crewrouter}"
      POSTGRES_USER: "\${CR_DB_USER:-crewrouter}"
      POSTGRES_PASSWORD: "\${CR_DB_PASSWORD}"
    volumes:
      - crewrouter-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \${CR_DB_USER:-crewrouter}"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 10s
    networks:
      - crewrouter-net
${caddyBlock}
volumes:
  crewrouter-data:
    driver: local
  crewrouter-logs:
    driver: local
${caddyVolumes}
networks:
  crewrouter-net:
    driver: bridge
`;
}

function renderCaddyfile(domain) {
  return `${domain} {
    reverse_proxy crewrouter:20003
}
`;
}

function renderEnvFile({
  port = 20003,
  host = 'localhost',
  sessionSecret = crypto.randomBytes(32).toString('hex'),
  dbName = 'crewrouter',
  dbUser = 'crewrouter',
  dbPassword = crypto.randomBytes(16).toString('hex'),
  domain = '',
} = {}) {
  return `# CrewRouter 部署环境变量（由 cr deploy 自动生成）
CR_APP_PORT=${Number(port) || 20003}
CR_APP_HOST=${domain || host}
CR_SESSION_SECRET=${sessionSecret}

CR_DB_HOST=postgres
CR_DB_PORT=5432
CR_DB_NAME=${dbName}
CR_DB_USER=${dbUser}
CR_DB_PASSWORD=${dbPassword}

CR_EMAIL_ADDRESS=
CR_EMAIL_PASSWORD=
CR_SMTP_HOST=
CR_SMTP_PORT=465
CR_SMTP_SSL=true

CR_FEISHU_APP_ID=
CR_FEISHU_APP_SECRET=
CR_FEISHU_TENANT_KEY=

CR_GITHUB_CLIENT_ID=
CR_GITHUB_CLIENT_SECRET=
CR_GITHUB_REDIRECT_URI=
`;
}

function parseEnvFile(filePath) {
  const out = {};
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx <= 0) continue;
      out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
    }
  } catch (_) { /* ignore */ }
  return out;
}

function writeDeployFiles(deployDir, options = {}) {
  fs.mkdirSync(deployDir, { recursive: true, mode: 0o755 });
  const envPath = path.join(deployDir, '.env');
  const composePath = path.join(deployDir, 'docker-compose.yml');

  // Preserve existing secrets if .env already exists unless overwriteSecrets=true
  const existingEnv = fs.existsSync(envPath) ? parseEnvFile(envPath) : {};
  const sessionSecret = (!options.overwriteSecrets && existingEnv.CR_SESSION_SECRET)
    || options.sessionSecret
    || crypto.randomBytes(32).toString('hex');
  const dbPassword = (!options.overwriteSecrets && existingEnv.CR_DB_PASSWORD)
    || options.dbPassword
    || crypto.randomBytes(16).toString('hex');

  const domain = String(options.domain || '').trim();
  const composeContent = renderComposeYaml({
    image: options.image || DEFAULT_IMAGE,
    enableCaddy: Boolean(domain),
  });
  fs.writeFileSync(composePath, composeContent, 'utf8');

  const envContent = renderEnvFile({
    port: options.port,
    host: options.host,
    sessionSecret,
    dbName: options.dbName || existingEnv.CR_DB_NAME || 'crewrouter',
    dbUser: options.dbUser || existingEnv.CR_DB_USER || 'crewrouter',
    dbPassword,
    domain,
  });
  fs.writeFileSync(envPath, envContent, { mode: 0o600 });
  try { fs.chmodSync(envPath, 0o600); } catch (_) {}

  if (domain) {
    fs.writeFileSync(path.join(deployDir, 'Caddyfile'), renderCaddyfile(domain), 'utf8');
  }

  return {
    deployDir,
    composePath,
    envPath,
    caddyPath: domain ? path.join(deployDir, 'Caddyfile') : null,
    dbName: options.dbName || existingEnv.CR_DB_NAME || 'crewrouter',
    dbUser: options.dbUser || existingEnv.CR_DB_USER || 'crewrouter',
  };
}

function composeArgs(composeCmd, deployDir, args) {
  const [bin, ...prefix] = composeCmd;
  const composeFile = path.join(deployDir, 'docker-compose.yml');
  return {
    bin,
    args: [...prefix, '-f', composeFile, ...args],
  };
}

function runCompose(composeCmd, deployDir, args, { stdio = 'pipe', timeout = 300000, run = spawnSync } = {}) {
  const cmd = composeArgs(composeCmd, deployDir, args);
  const res = run(cmd.bin, cmd.args, {
    cwd: deployDir,
    stdio,
    encoding: 'utf8',
    timeout,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = String(res.stderr || res.stdout || '').trim();
    throw new Error(`Docker Compose 执行失败 (${cmd.args.join(' ')}): ${detail || `exit ${res.status}`}`);
  }
  return res;
}

function spawnComposeStream(composeCmd, deployDir, args) {
  const cmd = composeArgs(composeCmd, deployDir, args);
  return spawn(cmd.bin, cmd.args, { cwd: deployDir, stdio: 'inherit' });
}

module.exports = {
  DEFAULT_IMAGE,
  defaultDeployDir,
  detectLanIp,
  detectDocker,
  renderComposeYaml,
  renderCaddyfile,
  renderEnvFile,
  parseEnvFile,
  writeDeployFiles,
  composeArgs,
  runCompose,
  spawnComposeStream,
};
