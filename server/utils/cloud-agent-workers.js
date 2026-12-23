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
const {
  currentCloudAgentHostConfig,
  loadCloudAgentHostConfig,
} = require('./cloud-agent-host-config');

const WORKER_STATUS = Object.freeze({
  PENDING: 'pending',
  PROVISIONING: 'provisioning',
  READY: 'ready',
  FAILED: 'failed',
  DISABLED: 'disabled',
});

// 每个 Worker 在宿主上使用独立的 UID/GID 区间：容器内 1000 映射到
// WORKER_UID_BASE + userId * 65536 + 1000，避免不同 Worker 以同一宿主 UID
// 访问彼此的持久目录。1<<20 起避开系统用户与 rootless subuid 区间。
const WORKER_UID_BASE = 1048576;
const WORKER_UID_SPAN = 65536;
const QUOTA_PROJECT_ID_BASE = 1000000;

// light 模式（网页搜索/抓取/计划/提问）拒绝一切本地文件、命令与自动化工具。
// Blora 的用户级权限规则 deny 优先级最高，即使会话处于 bypassPermissions
// 也会生效；sandbox 模式写入空规则保持完整能力。
const LIGHT_DENY_TOOLS = Object.freeze([
  'read_file', 'write_file', 'view_image', 'list_dir', 'search', 'grep', 'glob', 'read_document',
  'shell', 'process', 'apply_patch', 'execute_code', 'notebook_edit',
  'lsp', 'artifact', 'browser', 'computer',
  'git_status', 'git_diff', 'git_log', 'git_branch', 'git_worktree',
  'generate_image', 'edit_image', 'generate_video', 'text_to_speech', 'vision_analyze',
  'subagent', 'agent_message', 'delegate', 'handoff', 'skill', 'skill_manage', 'session_search',
  'workflow', 'goal', 'team', 'team_task', 'schedule', 'schedule_task',
  'mcp_*', 'plugin_*',
]);

function permissionRules(mode) {
  const rules = mode === 'light'
    ? LIGHT_DENY_TOOLS.map(pattern => ({ effect: 'deny', target: { kind: 'tool', pattern } }))
    : [];
  return JSON.stringify({ version: 1, rules });
}

function workerUidBase(userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`无效的用户标识：${userId}`);
  return WORKER_UID_BASE + id * WORKER_UID_SPAN;
}

function workerHostUid(userId) {
  return workerUidBase(userId) + 1000;
}

function quotaProjectId(userId) {
  return QUOTA_PROJECT_ID_BASE + Number(userId);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function workerSecretPaths(root) {
  return [
    `${root}/home/.config/blora/connector.json`,
    `${root}/home/.config/blora/crewrouter.json`,
    `${root}/home/permissions.json`,
  ];
}

function secretCleanupCommand(root) {
  return `rm -f ${workerSecretPaths(root).map(shellQuote).join(' ')}`;
}

function workerHost() {
  const raw = String(currentCloudAgentHostConfig().host || '').trim();
  return raw && !raw.includes('..') ? raw : '';
}

// 非 root 的 SSH 用户使用 rootless Podman：不能 chown 任意宿主 UID，也不能
// 配置 XFS 项目配额；容器通过 --userns=keep-id 把宿主用户映射为容器内 1000。
function rootlessHost() {
  return currentCloudAgentHostConfig().rootless === true;
}

function workerRoot(userId) {
  const configured = String(currentCloudAgentHostConfig().rootDir || '').trim();
  const base = configured || '/var/lib/cr-cloud-agent/users';
  return `${base.replace(/\/+$/, '')}/u${userId}`;
}

function containerName(userId) {
  return `cr-cloud-agent-u${userId}`;
}

function workerImage() {
  return String(currentCloudAgentHostConfig().image || 'cr-cloud-agent:local').trim() || 'cr-cloud-agent:local';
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

async function prepareWorkerDirs(host, root, userId) {
  const hostUid = workerHostUid(userId);
  // 先建目录再写文件：直接在缺失的目录里重定向会失败。容器内用户可以控制
  // home/workspace，因此逐级拒绝符号链接，避免 root 写入时跟随到宿主路径。
  const dirs = [
    root,
    `${root}/home`,
    `${root}/home/.config`,
    `${root}/home/.config/blora`,
    `${root}/workspace`,
  ];
  const command = [
    'set -eu',
    ...dirs.map(dir => `if [ -L ${shellQuote(dir)} ]; then echo ${shellQuote(`refusing symlink path: ${dir}`)} >&2; exit 24; fi`),
    `mkdir -p ${root}/home/.config/blora ${root}/workspace`,
    ...dirs.map(dir => `if [ -L ${shellQuote(dir)} ] || [ ! -d ${shellQuote(dir)} ]; then echo ${shellQuote(`unsafe worker path: ${dir}`)} >&2; exit 25; fi`),
    ...(rootlessHost() ? [] : [`chown -R ${hostUid}:${hostUid} ${root}/home ${root}/workspace`]),
    `chmod 700 ${root} ${root}/home ${root}/home/.config ${root}/home/.config/blora ${root}/workspace`,
  ].join('\n');
  return runSsh(host, command);
}

async function writeWorkerFile(host, path, content) {
  const quoted = shellQuote(path);
  // 删除旧文件后用 noclobber 创建，避免跟随符号链接覆盖宿主任意文件。
  return runSsh(host, `rm -f ${quoted} && umask 077 && (set -C; cat > ${quoted}) && chmod 600 ${quoted}`, content);
}

function workspaceQuotaCommand(root, quotaMb, userId) {
  const projectId = quotaProjectId(userId);
  const workspace = shellQuote(`${root}/workspace`);
  if (quotaMb === 0) {
    // 0 表示不限制：尽力清除旧的项目配额；宿主不支持时忽略。
    return [
      'if command -v xfs_quota >/dev/null 2>&1; then',
      `  workspace=${workspace}`,
      '  mnt=$(findmnt -no TARGET -T "$workspace" 2>/dev/null || true)',
      '  if [ -n "$mnt" ] && findmnt -no OPTIONS -T "$workspace" 2>/dev/null | grep -Eq \'(^|,)(prjquota|pquota)(,|$)\'; then',
      `    xfs_quota -x -c "limit -p bhard=0 bsoft=0 ${projectId}" "$mnt" >/dev/null 2>&1 || true`,
      '  fi',
      'fi',
    ].join('\n');
  }
  return [
    'set -eu',
    `workspace=${workspace}`,
    'command -v xfs_quota >/dev/null 2>&1 || { echo "xfs_quota is not installed on worker host" >&2; exit 21; }',
    'fstype=$(findmnt -no FSTYPE -T "$workspace" 2>/dev/null || true)',
    'if [ "$fstype" != "xfs" ]; then echo "workspace filesystem is ${fstype:-unknown}, XFS project quota required" >&2; exit 22; fi',
    'if ! findmnt -no OPTIONS -T "$workspace" 2>/dev/null | grep -Eq \'(^|,)(prjquota|pquota)(,|$)\'; then echo "workspace filesystem is not mounted with prjquota/pquota" >&2; exit 23; fi',
    'mnt=$(findmnt -no TARGET -T "$workspace")',
    `xfs_quota -x -c "project -s -p $workspace ${projectId}" "$mnt" >/dev/null`,
    `xfs_quota -x -c "limit -p bhard=${quotaMb}m bsoft=${quotaMb}m ${projectId}" "$mnt" >/dev/null`,
  ].join('\n');
}

async function applyWorkspaceQuota(host, root, quotaMb, userId) {
  if (rootlessHost()) {
    if (quotaMb === 0) return { ok: true };
    return { ok: false, error: 'rootless Worker 主机不支持 XFS 项目配额，请将工作区配额设为 0（不限制）' };
  }
  const command = workspaceQuotaCommand(root, quotaMb, userId);
  return runSsh(host, command);
}

function buildStartCommand(root, name, userId) {
  const rootless = rootlessHost();
  const uidBase = workerUidBase(userId);
  const hostUid = uidBase + 1000;
  // podman run 的所有参数必须属于同一条命令；只有步骤之间才用 && 连接。
  const runCommand = [
    'podman run -d',
    `--name ${name}`,
    '--restart=always',
    '--user 1000:1000',
    ...(rootless
      ? ['--userns=keep-id']
      : [
          `--uidmap 0:${uidBase}:${WORKER_UID_SPAN}`,
          `--gidmap 0:${uidBase}:${WORKER_UID_SPAN}`,
        ]),
    '--read-only',
    '--tmpfs /tmp:rw,size=256m',
    '--tmpfs /run:rw,size=64m',
    `--volume ${root}/home:/data/home:rw,Z`,
    `--volume ${root}/workspace:/workspace:rw,Z`,
    '--env HOME=/data/home',
    '--env BLORA_HOME=/data/home',
    '--env XDG_CONFIG_HOME=/data/home/.config',
    '--env BLORA_CONNECTOR_CONFIG=/data/home/.config/blora/connector.json',
    '--env BLORA_NETWORK=1',
    '--memory=768m',
    '--cpus=1',
    '--pids-limit=256',
    '--cap-drop=ALL',
    '--security-opt no-new-privileges',
    workerImage(),
  ].join(' ');
  return [
    `podman rm -f ${name} >/dev/null 2>&1 || true`,
    `mkdir -p ${root}/home/.config/blora ${root}/workspace`,
    ...(rootless ? [] : [`chown -R ${hostUid}:${hostUid} ${root}/home ${root}/workspace`]),
    `chmod 700 ${root} ${root}/home ${root}/home/.config ${root}/home/.config/blora ${root}/workspace`,
    runCommand,
  ].join(' && ');
}

async function startWorkerContainer(host, root, name, userId) {
  return runSsh(host, buildStartCommand(root, name, userId));
}

// 重启后由 podman-restart.service 拉起带 restart 策略的容器；宿主机未启用时
// 仅记录警告，不阻断当前 Worker 启动。
// podman-restart.service 默认 OOMPolicy=stop：宿主内存紧张时内核 OOM 杀掉
// 该单元进程后 systemd 会执行 ExecStop（podman stop --service --all），
// 把所有 Worker 一并停掉且不再拉起。这里写入 OOMPolicy=continue 的 drop-in，
// 让 OOM 只杀进程而不触发整单元停止。
async function ensureWorkerAutostart(host) {
  const manager = rootlessHost() ? 'systemctl --user' : 'systemctl';
  const dropInDir = rootlessHost()
    ? '$HOME/.config/systemd/user/podman-restart.service.d'
    : '/etc/systemd/system/podman-restart.service.d';
  const dropInFile = `${dropInDir}/00-oom.conf`;
  const command = [
    `mkdir -p ${dropInDir}`,
    `[ -f ${dropInFile} ] && grep -qx 'OOMPolicy=continue' ${dropInFile} || printf '[Service]\\nOOMPolicy=continue\\n' > ${dropInFile}`,
    `${manager} daemon-reload`,
    `${manager} reset-failed podman-restart.service >/dev/null 2>&1 || true`,
    `${manager} enable --now podman-restart.service`,
  ].join('\n');
  const result = await runSsh(host, command);
  if (!result.ok) Logger.warn(`[云端 Worker] 启用开机自启失败: ${result.error}`);
  return result;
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
  await loadCloudAgentHostConfig();
  const normalizedMode = mode === 'sandbox' ? 'sandbox' : 'light';
  const quotaValue = Number(quotaMb);
  const normalizedQuota = Number.isInteger(quotaValue) && quotaValue >= 0 && quotaValue <= 65536
    ? quotaValue
    : 512;
  const host = workerHost();
  if (!host) {
    await ensureCloudAgentSchema();
    await ensureWorkerRow(userId, normalizedMode, normalizedQuota);
    await setStatus(userId, WORKER_STATUS.FAILED, '未配置云端 Worker 主机（CR_CLOUD_AGENT_HOST）');
    return { ok: false, error: '未配置云端 Worker 主机' };
  }
  if (rootlessHost() && normalizedQuota > 0) {
    return { ok: false, error: '当前宿主使用 rootless Podman，不支持 XFS 项目配额。请将工作区配额设为 0（不限制）后重试；本次未停止或清理现有 Worker。' };
  }
  await ensureCloudAgentSchema();
  await ensureWorkerRow(userId, normalizedMode, normalizedQuota);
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
    mode: normalizedMode,
    quotaMb: normalizedQuota,
  });

  let disrupted = false;
  try {
    const root = workerRoot(userId);
    const name = containerName(userId);
    const prepared = await prepareWorkerDirs(host, root, userId);
    if (!prepared.ok) throw new Error(`准备 Worker 目录失败：${prepared.error}`);
    // 配额校验必须在停止旧容器之前完成：配置不满足时保留现有 Worker。
    const quota = await applyWorkspaceQuota(host, root, normalizedQuota, userId);
    if (!quota.ok) throw new Error(`配置工作区磁盘配额失败：${quota.error}`);
    // 重建前先回收上一次遗留的连接器、Key 与远端密钥文件，避免残留。
    disrupted = true;
    await cleanupFailedWorker(userId);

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
    // 模式通过 Blora 用户级权限规则落地：light 拒绝本地文件/命令工具，
    // sandbox 写入空规则；每次重建都重写，避免旧规则残留。
    const rules = await writeWorkerFile(host, `${root}/home/permissions.json`, permissionRules(normalizedMode));
    if (!rules.ok) throw new Error(`写入权限规则失败：${rules.error}`);
    const started = await startWorkerContainer(host, root, name, userId);
    if (!started.ok) throw new Error(`启动 Worker 容器失败：${started.error}`);
    await ensureWorkerAutostart(host);

    await setStatus(userId, WORKER_STATUS.READY, '', {
      connectorId: connector.id,
      apiKeyId: apiKey.id,
    });
    return { ok: true, connectorId: connector.id, containerName: name, rootDir: root, modelId: model.id, mode: normalizedMode };
  } catch (error) {
    Logger.error(`[云端 Worker] 开通失败 user=${userId}: ${error.message}`);
    // 只有在已经停止旧容器/写入新配置后才清理，避免配额等前置校验失败误停旧 Worker。
    if (disrupted) await cleanupFailedWorker(userId);
    await setStatus(userId, WORKER_STATUS.FAILED, error.message);
    return { ok: false, error: error.message };
  }
}

async function cleanupFailedWorker(userId) {
  try {
    const row = await pool.query(
      'SELECT host, root_dir, container_name, connector_id, api_key_id FROM agent_cloud_workers WHERE user_id = $1',
      [userId]
    );
    const record = row.rows[0];
    if (!record) return;
    const host = record.host || workerHost();
    if (host) {
      const root = record.root_dir || workerRoot(userId);
      const name = record.container_name || containerName(userId);
      await runSsh(host, `(podman rm -f ${name} >/dev/null 2>&1 || true); ${secretCleanupCommand(root)}`);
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
  } catch (error) {
    Logger.error(`[云端 Worker] 回收失败残留 user=${userId}: ${error.message}`);
  }
}

async function teardownCloudWorker(userId) {
  await loadCloudAgentHostConfig();
  await ensureCloudAgentSchema();
  const row = await pool.query('SELECT * FROM agent_cloud_workers WHERE user_id = $1', [userId]);
  const record = row.rows[0];
  if (!record) return { ok: true };
  const host = record.host || workerHost();
  if (host) {
    const root = record.root_dir || workerRoot(userId);
    const name = record.container_name || containerName(userId);
    await runSsh(host, `(podman rm -f ${name} >/dev/null 2>&1 || true); ${secretCleanupCommand(root)}`);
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

// 宿主内存紧张时内核 OOM 可能杀掉 Worker 容器进程：Podman 会留下
// 「running 但进程已死」的僵尸状态，或者容器直接被停掉；podman-restart
// 服务本身也可能被 OOM 杀掉而处于 failed。这里定时通过 SSH 巡检并自愈。
const RECONCILE_TICK_MS = 60 * 1000;

function validContainerName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}$/.test(name);
}

function parseWorkerStates(stdout) {
  const workers = new Map();
  let restartService = '';
  for (const raw of String(stdout || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|');
    if (parts[0] === 'service') {
      restartService = parts[2] || '';
      continue;
    }
    if (parts[0] === 'worker') {
      workers.set(parts[1], {
        state: parts[2] || '',
        pid: Number(parts[3]) || 0,
        alive: parts[4] === '1',
      });
    }
  }
  return { workers, restartService };
}

async function inspectWorkerStates(host, names) {
  const list = names.map(shellQuote).join(' ');
  const manager = rootlessHost() ? 'systemctl --user' : 'systemctl';
  const command = [
    `for n in ${list}; do`,
    '  info=$(podman ps -a --filter "name=^${n}$" --format "{{.Names}}|{{.State}}|{{.Pid}}" 2>/dev/null | head -n 1)',
    '  if [ -z "$info" ]; then echo "worker|$n|missing|0|0"; continue; fi',
    '  state=$(printf "%s" "$info" | cut -d"|" -f2)',
    '  pid=$(printf "%s" "$info" | cut -d"|" -f3)',
    '  alive=0',
    '  if [ "$state" = "running" ] && [ -n "$pid" ] && [ -d "/proc/$pid" ]; then alive=1; fi',
    '  echo "worker|$n|$state|${pid:-0}|$alive"',
    'done',
    `echo "service|podman-restart|$(${manager} is-active podman-restart.service 2>/dev/null || true)"`,
  ].join('\n');
  return runSsh(host, command);
}

async function recoverWorkersOnHost(host, zombies, stopped) {
  const commands = [];
  for (const name of zombies) {
    // 僵尸容器的 conmon 已随进程被 OOM 杀掉，stop 可能报错但会把状态
    // 收敛为 exited，随后 start 才能重新拉起。
    commands.push(`podman stop -t 0 ${shellQuote(name)} >/dev/null 2>&1 || true`);
  }
  const toStart = [...zombies, ...stopped];
  if (toStart.length) {
    commands.push(`podman start ${toStart.map(shellQuote).join(' ')} >/dev/null 2>&1`);
  }
  if (!commands.length) return { ok: true };
  return runSsh(host, commands.join('\n'));
}

async function ensureRestartServiceHealthy(host) {
  const manager = rootlessHost() ? 'systemctl --user' : 'systemctl';
  return runSsh(host, `${manager} reset-failed podman-restart.service >/dev/null 2>&1 || true; ${manager} start podman-restart.service >/dev/null 2>&1`);
}

let reconcileRunning = false;

async function reconcileCloudWorkers({ db = pool } = {}) {
  if (reconcileRunning) return { skipped: true, checked: 0, recovered: [] };
  reconcileRunning = true;
  try {
    await loadCloudAgentHostConfig();
    await ensureCloudAgentSchema(db);
    const rows = await db.query(
      `SELECT w.user_id, w.host, w.container_name
         FROM agent_cloud_workers w
         JOIN users u ON u.id = w.user_id
        WHERE w.status = 'ready' AND u.cloud_agent_enabled = TRUE`
    );
    const byHost = new Map();
    for (const row of rows.rows) {
      const host = row.host || workerHost();
      const name = row.container_name || containerName(row.user_id);
      if (!host || !validContainerName(name)) continue;
      if (!byHost.has(host)) byHost.set(host, []);
      byHost.get(host).push({ userId: Number(row.user_id), name });
    }
    let checked = 0;
    const recovered = [];
    for (const [host, workers] of byHost) {
      const inspected = await inspectWorkerStates(host, workers.map(w => w.name));
      if (!inspected.ok) {
        Logger.warn(`[云端 Worker] 巡检宿主失败 host=${host}: ${inspected.error}`);
        continue;
      }
      const { workers: states, restartService } = parseWorkerStates(inspected.stdout);
      const zombies = [];
      const stopped = [];
      for (const worker of workers) {
        const state = states.get(worker.name);
        if (!state || state.state === 'missing') continue;
        checked += 1;
        if (state.state === 'running' && !state.alive) zombies.push(worker);
        else if (state.state !== 'running') stopped.push(worker);
      }
      const toRestart = [...zombies, ...stopped];
      if (toRestart.length) {
        const result = await recoverWorkersOnHost(host, zombies.map(w => w.name), stopped.map(w => w.name));
        if (result.ok) {
          for (const worker of toRestart) {
            recovered.push({ userId: worker.userId, name: worker.name });
          }
          Logger.warn(`[云端 Worker] 已自动拉起 ${toRestart.map(w => w.name).join(', ')} host=${host}`);
        } else {
          Logger.warn(`[云端 Worker] 自动拉起失败 host=${host}: ${result.error}`);
        }
      }
      if (restartService && restartService !== 'active') {
        await ensureRestartServiceHealthy(host);
        Logger.warn(`[云端 Worker] podman-restart.service 状态=${restartService}，已尝试恢复 host=${host}`);
      }
    }
    return { checked, recovered };
  } finally {
    reconcileRunning = false;
  }
}

let reconcileTimer = null;
let reconcileKickoff = null;

function startCloudWorkerReconciler({ intervalMs = RECONCILE_TICK_MS } = {}) {
  if (reconcileTimer) return;
  const tick = () => {
    void reconcileCloudWorkers().catch(error => {
      Logger.warn(`[云端 Worker] 巡检异常: ${error.message}`);
    });
  };
  reconcileTimer = setInterval(tick, Math.max(10_000, Number(intervalMs) || RECONCILE_TICK_MS));
  reconcileTimer.unref?.();
  reconcileKickoff = setTimeout(tick, 15_000);
  reconcileKickoff.unref?.();
  Logger.info('[云端 Worker] 自动恢复巡检器已启动');
}

function stopCloudWorkerReconciler() {
  if (reconcileTimer) clearInterval(reconcileTimer);
  if (reconcileKickoff) clearTimeout(reconcileKickoff);
  reconcileTimer = null;
  reconcileKickoff = null;
}

module.exports = {
  WORKER_STATUS,
  LIGHT_DENY_TOOLS,
  ensureCloudAgentSchema,
  provisionCloudWorker,
  teardownCloudWorker,
  cloudWorkerStatus,
  cleanupFailedWorker,
  buildStartCommand,
  permissionRules,
  quotaProjectId,
  secretCleanupCommand,
  workspaceQuotaCommand,
  workerHost,
  workerHostUid,
  workerImage,
  workerRoot,
  containerName,
  parseWorkerStates,
  reconcileCloudWorkers,
  startCloudWorkerReconciler,
  stopCloudWorkerReconciler,
};
