'use strict';

// 云端 Agent Worker：管理员在用户设置里开通后，由 CrewRouter 自动为该用户
// 创建专属 Worker（独立容器、模型 Key、连接器与持久工作区），并可一键回收。
//
// 设计要点：
// - 每个用户一个 Worker，绝不共享容器、工作区或模型 Key。
// - 模型调用仍走 CrewRouter 网关并计入该用户额度。
// - 连接器与 Key 只在开通时生成一次，停用即吊销。
// - 任何密钥都不写日志，只经 SSH 标准输入传递。

const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { connectorId, connectorToken, tokenPrefix, sha256 } = require('./agent-connector-security');
const { defaultPermissions } = require('./api-key-permissions');

const WORKER_STATUS = Object.freeze({
  PENDING: 'pending',
  PROVISIONING: 'provisioning',
  READY: 'ready',
  FAILED: 'failed',
  DISABLED: 'disabled',
});

function workerHost() {
  const raw = String(process.env.CR_CLOUD_AGENT_HOST || '').trim();
  return raw && !raw.includes('..') ? raw : '';
}

function workerRoot(userId) {
  const base = String(process.env.CR_CLOUD_AGENT_ROOT || '/var/lib/cr-cloud-agent/users').trim();
  return `${base.replace(/\/+$/, '')}/u${userId}`;
}

function containerName(userId) {
  return `cr-cloud-agent-u${userId}`;
}

function workerImage() {
  return String(process.env.CR_CLOUD_AGENT_IMAGE || 'cr-cloud-agent:local').trim() || 'cr-cloud-agent:local';
}

function publicOrigin() {
  const configured = String(process.env.CR_PUBLIC_ORIGIN || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const { originFor } = require('./agent-connector-url');
  return originFor({ protocol: 'https', get: () => '' });
}

function publicWsUrl() {
  const { websocketUrl } = require('./agent-connector-url');
  return websocketUrl({ protocol: 'https', get: () => '' });
}

async function ensureCloudAgentSchema(db = pool) {
  const users = await db.query("SELECT to_regclass('public.users') AS name");
  if (!users.rows[0]?.name) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_cloud_workers (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      connector_id TEXT,
      api_key_id INTEGER,
      model_id VARCHAR(100) NOT NULL DEFAULT '',
      host VARCHAR(120) NOT NULL DEFAULT '',
      container_name VARCHAR(120) NOT NULL DEFAULT '',
      root_dir VARCHAR(255) NOT NULL DEFAULT '',
      mode VARCHAR(16) NOT NULL DEFAULT 'light',
      workspace_quota_mb INTEGER NOT NULL DEFAULT 512,
      status VARCHAR(24) NOT NULL DEFAULT 'pending',
      error TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_cloud_workers_status ON agent_cloud_workers (status, updated_at DESC)`);
}

function sshArgs(host, command) {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', host, command];
}

function runSsh(host, command, stdin = '') {
  return new Promise((resolve) => {
    const child = execFile('ssh', sshArgs(host, command), { timeout: 60_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        resolve({ ok: false, error: String(stderr || error.message || '').trim().slice(0, 400) });
        return;
      }
      resolve({ ok: true, stdout: String(stdout || '').trim() });
    });
    if (stdin) {
      child.stdin.end(stdin);
    }
  });
}

async function resolveModel(userId, db = pool) {
  const scoped = await db.query(
    `SELECT m.id, m.name FROM models m
       JOIN team_models tm ON tm.model_id = m.id AND tm.enabled = TRUE
       JOIN users u ON u.team_id = tm.team_id
      WHERE u.id = $1 AND m.enabled = TRUE
      ORDER BY tm.id LIMIT 1`,
    [userId]
  );
  if (scoped.rows[0]) return scoped.rows[0];
  const fallback = await db.query('SELECT id, name FROM models WHERE enabled = TRUE ORDER BY id LIMIT 1');
  return fallback.rows[0] || null;
}

async function createConnector(user, db = pool) {
  const id = connectorId();
  const token = connectorToken();
  await db.query(
    `INSERT INTO agent_connectors (id, user_id, name, token_hash, token_prefix, status, source)
     VALUES ($1, $2, $3, $4, $5, 'active', 'cloud-worker')`,
    [id, user.id, `云端沙箱 · ${user.username}`.slice(0, 100), sha256(token), tokenPrefix(token)]
  );
  return { id, token };
}

async function createApiKey(user, model, db = pool) {
  const raw = `sk-${crypto.randomBytes(24).toString('hex')}`;
  const { encryptApiKeySecret } = require('./api-key-secret');
  const inserted = await db.query(
    `INSERT INTO api_keys
       (user_id, key_hash, key_prefix, name, permissions, custom_model_name, current_model_id, key_encrypted)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
     RETURNING id`,
    [
      user.id,
      sha256(raw),
      raw.slice(0, 12),
      `Cloud Agent Worker · ${user.username}`.slice(0, 255),
      JSON.stringify(defaultPermissions()),
      model.name,
      model.id,
      encryptApiKeySecret(raw),
    ]
  );
  return { id: inserted.rows[0].id, raw };
}

function connectorConfig(origin, connector, token, name) {
  return JSON.stringify({
    server: origin,
    wsUrl: publicWsUrl(),
    connectorId: connector.id,
    name,
    token,
    pairedAt: new Date().toISOString(),
  });
}

function providerConfig(origin, apiKey, model) {
  return JSON.stringify({
    base_url: origin,
    api_key: apiKey.raw,
    key_id: String(apiKey.id),
    model_id: model.id,
    model_name: model.name,
  });
}

async function prepareWorkerDirs(host, root) {
  // 先建目录再写文件：直接在缺失的目录里重定向会失败。
  return runSsh(
    host,
    `mkdir -p ${root}/home/.config/blora ${root}/workspace && chown -R 1000:1000 ${root}/home ${root}/workspace`
  );
}

async function writeWorkerFile(host, path, content) {
  return runSsh(host, `umask 077 && cat > ${path}`, content);
}

function buildStartCommand(root, name, quotaMb) {
  const memory = quotaMb >= 1024 ? '1024m' : '768m';
  // podman run 的所有参数必须属于同一条命令；只有步骤之间才用 && 连接。
  const runCommand = [
    'podman run -d',
    `--name ${name}`,
    '--user 1000:1000',
    '--read-only',
    '--tmpfs /tmp:rw,size=256m',
    '--tmpfs /run:rw,size=64m',
    `--volume ${root}/home:/data/home:rw,Z`,
    `--volume ${root}/workspace:/workspace:rw,Z`,
    '--env HOME=/data/home',
    '--env BLORA_HOME=/data/home',
    '--env XDG_CONFIG_HOME=/data/home/.config',
    '--env BLORA_CONNECTOR_CONFIG=/data/home/.config/blora/connector.json',
    `--memory=${memory}`,
    '--cpus=1',
    '--pids-limit=256',
    '--cap-drop=ALL',
    '--security-opt no-new-privileges',
    workerImage(),
  ].join(' ');
  return [
    `podman rm -f ${name} >/dev/null 2>&1 || true`,
    `mkdir -p ${root}/home/.config/blora ${root}/workspace`,
    `chown -R 1000:1000 ${root}/home ${root}/workspace`,
    runCommand,
  ].join(' && ');
}

async function startWorkerContainer(host, root, name, quotaMb) {
  return runSsh(host, buildStartCommand(root, name, quotaMb));
}

async function setStatus(userId, status, error = '', extra = {}) {
  await pool.query(
    `UPDATE agent_cloud_workers
        SET status = $2, error = $3,
            connector_id = COALESCE($4, connector_id),
            api_key_id = COALESCE($5, api_key_id),
            model_id = COALESCE($6, model_id),
            host = COALESCE($7, host),
            container_name = COALESCE($8, container_name),
            root_dir = COALESCE($9, root_dir),
            mode = COALESCE($10, mode),
            workspace_quota_mb = COALESCE($11, workspace_quota_mb),
            updated_at = now()
      WHERE user_id = $1`,
    [
      userId,
      status,
      String(error || '').slice(0, 500),
      extra.connectorId ?? null,
      extra.apiKeyId ?? null,
      extra.modelId ?? null,
      extra.host ?? null,
      extra.containerName ?? null,
      extra.rootDir ?? null,
      extra.mode ?? null,
      extra.quotaMb ?? null,
    ]
  );
}

async function ensureWorkerRow(userId, mode, quotaMb, db = pool) {
  await db.query(
    `INSERT INTO agent_cloud_workers (user_id, mode, workspace_quota_mb, status)
     VALUES ($1, $2, $3, 'pending')
     ON CONFLICT (user_id) DO UPDATE
        SET mode = EXCLUDED.mode,
            workspace_quota_mb = EXCLUDED.workspace_quota_mb,
            updated_at = now()`,
    [userId, mode, quotaMb]
  );
}

async function provisionCloudWorker(userId, { mode = 'light', quotaMb = 512 } = {}) {
  const host = workerHost();
  if (!host) {
    await ensureCloudAgentSchema();
    await ensureWorkerRow(userId, mode, quotaMb);
    await setStatus(userId, WORKER_STATUS.FAILED, '未配置云端 Worker 主机（CR_CLOUD_AGENT_HOST）');
    return { ok: false, error: '未配置云端 Worker 主机' };
  }
  await ensureCloudAgentSchema();
  await ensureWorkerRow(userId, mode, quotaMb);
  const origin = publicOrigin();
  if (!origin) {
    await setStatus(userId, WORKER_STATUS.FAILED, '未配置对外地址（CR_PUBLIC_ORIGIN）');
    return { ok: false, error: '未配置对外地址' };
  }
  const userResult = await pool.query('SELECT id, username FROM users WHERE id = $1', [userId]);
  const user = userResult.rows[0];
  if (!user) return { ok: false, error: '用户不存在' };
  const model = await resolveModel(userId);
  if (!model) {
    await setStatus(userId, WORKER_STATUS.FAILED, '没有可用的模型，无法为该用户开通云端 Worker');
    return { ok: false, error: '没有可用模型' };
  }

  await setStatus(userId, WORKER_STATUS.PROVISIONING, '', {
    modelId: model.id,
    host,
    containerName: containerName(userId),
    rootDir: workerRoot(userId),
    mode,
    quotaMb,
  });

  try {
    const root = workerRoot(userId);
    const name = containerName(userId);
    // 重建前先回收上一次遗留的连接器与 Key，避免同一用户出现多条记录。
    await cleanupFailedWorker(userId);
    const prepared = await prepareWorkerDirs(host, root);
    if (!prepared.ok) throw new Error(`准备 Worker 目录失败：${prepared.error}`);

    const connector = await createConnector(user);
    const apiKey = await createApiKey(user, model);
    await setStatus(userId, WORKER_STATUS.PROVISIONING, '', {
      connectorId: connector.id,
      apiKeyId: apiKey.id,
    });

    const written = await writeWorkerFile(
      host,
      `${root}/home/.config/blora/connector.json`,
      connectorConfig(origin, connector, connector.token, `云端沙箱 · ${user.username}`.slice(0, 100))
    );
    if (!written.ok) throw new Error(`写入连接器配置失败：${written.error}`);
    const provider = await writeWorkerFile(
      host,
      `${root}/home/.config/blora/crewrouter.json`,
      providerConfig(origin, apiKey, model)
    );
    if (!provider.ok) throw new Error(`写入模型配置失败：${provider.error}`);
    const started = await startWorkerContainer(host, root, name, quotaMb);
    if (!started.ok) throw new Error(`启动 Worker 容器失败：${started.error}`);

    await setStatus(userId, WORKER_STATUS.READY, '', {
      connectorId: connector.id,
      apiKeyId: apiKey.id,
    });
    return { ok: true, connectorId: connector.id, containerName: name, rootDir: root, modelId: model.id };
  } catch (error) {
    Logger.error(`[云端 Worker] 开通失败 user=${userId}: ${error.message}`);
    // 失败时回收已经生成的连接器与 Key，避免留下不可用的连接器条目。
    await cleanupFailedWorker(userId);
    await setStatus(userId, WORKER_STATUS.FAILED, error.message);
    return { ok: false, error: error.message };
  }
}

async function cleanupFailedWorker(userId) {
  try {
    const row = await pool.query('SELECT connector_id, api_key_id FROM agent_cloud_workers WHERE user_id = $1', [userId]);
    const record = row.rows[0];
    if (!record) return;
    if (record.connector_id) {
      await pool.query(
        `UPDATE agent_connectors SET status = 'revoked', revoked_at = now() WHERE id = $1 AND user_id = $2`,
        [record.connector_id, userId]
      );
    }
    if (record.api_key_id) {
      await pool.query('UPDATE api_keys SET enabled = FALSE WHERE id = $1 AND user_id = $2', [record.api_key_id, userId]);
    }
  } catch (error) {
    Logger.error(`[云端 Worker] 回收失败残留 user=${userId}: ${error.message}`);
  }
}

async function teardownCloudWorker(userId) {
  await ensureCloudAgentSchema();
  const row = await pool.query('SELECT * FROM agent_cloud_workers WHERE user_id = $1', [userId]);
  const record = row.rows[0];
  if (!record) return { ok: true };
  const host = record.host || workerHost();
  if (host) {
    await runSsh(host, `podman rm -f ${record.container_name || containerName(userId)} >/dev/null 2>&1 || true`);
  }
  if (record.connector_id) {
    await pool.query(
      `UPDATE agent_connectors SET status = 'revoked', revoked_at = now() WHERE id = $1 AND user_id = $2`,
      [record.connector_id, userId]
    );
  }
  if (record.api_key_id) {
    await pool.query('UPDATE api_keys SET enabled = FALSE WHERE id = $1 AND user_id = $2', [record.api_key_id, userId]);
  }
  await pool.query(
    `UPDATE agent_cloud_workers SET status = 'disabled', error = '', updated_at = now() WHERE user_id = $1`,
    [userId]
  );
  return { ok: true };
}

async function cloudWorkerStatus(userId) {
  await ensureCloudAgentSchema();
  const row = await pool.query(
    `SELECT user_id, status, error, mode, workspace_quota_mb, model_id, container_name, root_dir, updated_at
       FROM agent_cloud_workers WHERE user_id = $1`,
    [userId]
  );
  return row.rows[0] || null;
}

module.exports = {
  WORKER_STATUS,
  ensureCloudAgentSchema,
  provisionCloudWorker,
  teardownCloudWorker,
  cloudWorkerStatus,
  cleanupFailedWorker,
  buildStartCommand,
  workerHost,
  workerImage,
  workerRoot,
  containerName,
};
