'use strict';

// GitHub Actions OIDC 用户级绑定（settings 表存管理员总开关，bindings 表存用户绑定）。
// 不需要修改 config.json 或重启服务；换 token 时严格按 GitHub OIDC 的 actor_id 匹配。

const crypto = require('node:crypto');

const POLICY_KEY = 'github_actions_oidc_policy';
const BINDINGS_TABLE = 'github_actions_bindings';
const DEFAULT_WORKFLOW_PATH = '.github/workflows/blora.yml';
const SUPPORTED_BINDING_EVENTS = new Set(['issue_comment', 'push', 'workflow_dispatch']);
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

let schemaReady = false;
let schemaPromise = null;
let schemaDb = null;

function resetGithubActionsBindingSchemaCache() {
  schemaReady = false;
  schemaPromise = null;
  schemaDb = null;
}

function cleanString(value, max = 255) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeRepository(value) {
  const raw = cleanString(value, 255).replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
  return REPOSITORY_RE.test(raw) ? raw : '';
}

function normalizeRepositoryList(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const out = [];
  for (const item of list) {
    const repo = normalizeRepository(item);
    if (repo && !out.some(r => r.toLowerCase() === repo.toLowerCase())) out.push(repo);
  }
  return out;
}

function normalizeWorkflowPath(value) {
  const raw = cleanString(value || DEFAULT_WORKFLOW_PATH, 255).replace(/^\/+/, '');
  if (!/^\.github\/workflows\/[A-Za-z0-9_.-]+\.(?:yml|yaml)$/.test(raw)) return '';
  return raw;
}

async function ensureGithubActionsBindingSchema(db) {
  if (schemaDb && schemaDb !== db) resetGithubActionsBindingSchemaCache();
  schemaDb = db;
  if (schemaReady) return;
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS github_actions_bindings (
          id BIGSERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          repository VARCHAR(255) NOT NULL,
          github_actor_id VARCHAR(64) NOT NULL,
          github_login VARCHAR(100) NOT NULL DEFAULT '',
          api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
          workflow_path VARCHAR(255) NOT NULL DEFAULT '${DEFAULT_WORKFLOW_PATH}',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (user_id, repository)
        )
      `);
      await db.query(`ALTER TABLE github_actions_bindings ADD COLUMN IF NOT EXISTS github_login VARCHAR(100) NOT NULL DEFAULT ''`);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_github_actions_bindings_repo_actor
        ON github_actions_bindings (lower(repository), github_actor_id)`);
      schemaReady = true;
    })().catch(error => {
      schemaPromise = null;
      throw error;
    });
  }
  await schemaPromise;
}

function normalizePolicy(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: source.enabled === true,
    allowedRepositories: normalizeRepositoryList(source.allowedRepositories),
    updatedAt: source.updatedAt || null,
  };
}

async function getAdminPolicy(db) {
  try {
    const result = await db.query('SELECT value FROM settings WHERE key = $1', [POLICY_KEY]);
    const raw = result.rows[0]?.value;
    return normalizePolicy(typeof raw === 'string' ? JSON.parse(raw) : raw);
  } catch (error) {
    if (error?.code !== '42P01') throw error;
    return normalizePolicy({});
  }
}

async function saveAdminPolicy(db, input) {
  const current = await getAdminPolicy(db);
  const next = normalizePolicy({
    enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
    allowedRepositories: input.allowedRepositories !== undefined ? input.allowedRepositories : current.allowedRepositories,
    updatedAt: new Date().toISOString(),
  });
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [POLICY_KEY, JSON.stringify(next)]
  );
  return next;
}

function publicBaseUrl(config, req) {
  const fromConfig = cleanString(config?.app?.publicOrigin || config?.oauth?.issuer, 500).replace(/\/+$/, '');
  if (fromConfig) return fromConfig;
  if (req) {
    const proto = req.get?.('x-forwarded-proto') || req.protocol || 'http';
    const host = req.get?.('x-forwarded-host') || req.get?.('host');
    if (host) return `${String(proto).split(',')[0]}://${String(host).split(',')[0]}`.replace(/\/+$/, '');
  }
  return '';
}

function audienceFor(baseUrl) {
  return `${String(baseUrl || '').replace(/\/+$/, '')}/oauth/github-actions`;
}

async function getGithubIdentityForUser(db, userId) {
  const result = await db.query(
    `SELECT subject, metadata FROM user_identities WHERE user_id = $1 AND provider = 'github' LIMIT 1`,
    [userId]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    subject: String(row.subject),
    login: cleanString(row.metadata?.login || '', 100),
  };
}

const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

function resolveGithubLoginNumericId(login, { httpsModule = require('node:https') } = {}) {
  const cleanLogin = cleanString(login, 100);
  if (!GITHUB_LOGIN_RE.test(cleanLogin)) {
    return Promise.reject(Object.assign(new Error('GitHub 用户名格式无效'), { status: 400, code: 'invalid_github_login' }));
  }
  return new Promise((resolve, reject) => {
    const req = httpsModule.get(`https://api.github.com/users/${encodeURIComponent(cleanLogin)}`, {
      headers: { 'User-Agent': 'CrewRouter-GitHub-Actions-Bindings', Accept: 'application/vnd.github+json' },
      timeout: 8000,
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 256 * 1024) res.destroy(new Error('response too large'));
      });
      res.on('end', () => {
        if (res.statusCode === 404) return reject(Object.assign(new Error(`GitHub 用户 @${cleanLogin} 不存在`), { status: 400, code: 'github_user_not_found' }));
        if (res.statusCode !== 200) return reject(Object.assign(new Error('查询 GitHub 用户失败，请稍后重试'), { status: 502, code: 'github_api_error' }));
        try {
          const data = JSON.parse(body);
          if (!Number.isSafeInteger(data.id) || data.id < 1) throw new Error('missing id');
          return resolve({ actorId: String(data.id), login: String(data.login || cleanLogin) });
        } catch {
          return reject(Object.assign(new Error('GitHub API 响应格式无效'), { status: 502, code: 'github_api_error' }));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', error => reject(Object.assign(new Error(`连接 GitHub 失败: ${error.message}`), { status: 502, code: 'github_network_error' })));
  });
}

async function listUserBindings(db, userId) {
  await ensureGithubActionsBindingSchema(db);
  const result = await db.query(
    `SELECT b.id, b.repository, b.github_actor_id, b.github_login, b.api_key_id, b.workflow_path, b.created_at, b.updated_at,
            ak.name AS key_name, ak.enabled AS key_enabled, ak.permissions AS key_permissions,
            ak.expires_at AS key_expires_at
       FROM github_actions_bindings b
       LEFT JOIN api_keys ak ON ak.id = b.api_key_id
      WHERE b.user_id = $1
      ORDER BY b.created_at ASC`,
    [userId]
  );
  const github = await getGithubIdentityForUser(db, userId);
  const keysResult = await db.query(
    `SELECT id, name, enabled, expires_at, permissions, custom_model_name, current_model_id
       FROM api_keys WHERE user_id = $1 ORDER BY created_at ASC`,
    [userId]
  );
  return {
    github,
    bindings: result.rows.map(row => ({
      id: Number(row.id),
      repository: row.repository,
      githubActorId: String(row.github_actor_id),
      githubLogin: row.github_login || '',
      apiKeyId: Number(row.api_key_id),
      keyName: row.key_name || '',
      keyEnabled: row.key_enabled !== false,
      keyPermissions: Array.isArray(row.key_permissions) ? row.key_permissions : [],
      keyExpiresAt: row.key_expires_at || null,
      workflowPath: row.workflow_path,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    apiKeys: keysResult.rows.map(row => ({
      id: Number(row.id),
      name: row.name || '',
      enabled: row.enabled !== false,
      expiresAt: row.expires_at || null,
      permissions: Array.isArray(row.permissions) ? row.permissions : [],
      model: row.current_model_id || row.custom_model_name || '',
    })),
  };
}

async function prepareUserBinding(db, userId, input, deps = {}) {
  await ensureGithubActionsBindingSchema(db);
  const repository = normalizeRepository(input.repository);
  if (!repository) throw Object.assign(new Error('仓库格式无效，请使用 owner/repo（例如 owner/blora-demo）'), { status: 400, code: 'invalid_repository' });
  const workflowPath = normalizeWorkflowPath(input.workflowPath || DEFAULT_WORKFLOW_PATH);
  if (!workflowPath) throw Object.assign(new Error('工作流路径格式无效，必须形如 .github/workflows/blora.yml'), { status: 400, code: 'invalid_workflow_path' });

  const linkedIdentity = await getGithubIdentityForUser(db, userId);
  const githubUsername = cleanString(input.githubUsername || input.githubLogin || '', 100);
  let actorId = '';
  let actorLogin = '';
  if (linkedIdentity && /^\d+$/.test(linkedIdentity.subject)) {
    if (githubUsername && linkedIdentity.login && githubUsername.toLowerCase() !== linkedIdentity.login.toLowerCase()) {
      throw Object.assign(new Error(`当前账户已绑定 GitHub 账号 @${linkedIdentity.login}，与填写的 @${githubUsername} 不一致`), { status: 400, code: 'github_identity_mismatch' });
    }
    actorId = linkedIdentity.subject;
    actorLogin = linkedIdentity.login || githubUsername;
  } else {
    if (!githubUsername) {
      throw Object.assign(new Error('请填写你在 GitHub 上的用户名（用于把评论者身份关联到你的模型 Key）'), { status: 400, code: 'github_username_required' });
    }
    const lookup = deps.resolveGithubLogin || resolveGithubLoginNumericId;
    const resolved = await lookup(githubUsername);
    actorId = resolved.actorId;
    actorLogin = resolved.login || githubUsername;
  }

  const keyId = Number(input.apiKeyId);
  if (!Number.isSafeInteger(keyId) || keyId < 1) {
    throw Object.assign(new Error('请选择本人名下的一把 API Key'), { status: 400, code: 'invalid_api_key' });
  }
  const keyResult = await db.query(
    `SELECT id, name, enabled, expires_at, permissions FROM api_keys WHERE id = $1 AND user_id = $2`,
    [keyId, userId]
  );
  const key = keyResult.rows[0];
  if (!key) throw Object.assign(new Error('API Key 不存在或不属于当前账户'), { status: 400, code: 'api_key_not_owned' });
  if (key.enabled !== true) throw Object.assign(new Error('所选 API Key 已被停用'), { status: 400, code: 'api_key_disabled' });
  if (key.expires_at && new Date(key.expires_at).getTime() <= Date.now()) {
    throw Object.assign(new Error('所选 API Key 已过期'), { status: 400, code: 'api_key_expired' });
  }
  const permissions = Array.isArray(key.permissions) ? key.permissions : [];
  if (!permissions.includes('gateway.chat')) {
    throw Object.assign(new Error('所选 API Key 未开启「模型对话 (gateway.chat)」权限'), { status: 400, code: 'api_key_permission_missing' });
  }

  return { repository, workflowPath, actorId, actorLogin, keyId, keyName: key.name || '' };
}

async function persistUserBinding(db, userId, prepared) {
  const result = await db.query(
    `INSERT INTO github_actions_bindings (user_id, repository, github_actor_id, github_login, api_key_id, workflow_path)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, repository)
     DO UPDATE SET github_actor_id = EXCLUDED.github_actor_id, github_login = EXCLUDED.github_login,
                   api_key_id = EXCLUDED.api_key_id, workflow_path = EXCLUDED.workflow_path, updated_at = now()
     RETURNING id, repository, api_key_id, workflow_path, updated_at`,
    [userId, prepared.repository, prepared.actorId, prepared.actorLogin, prepared.keyId, prepared.workflowPath]
  );
  return result.rows[0];
}

async function upsertUserBinding(db, userId, input, deps = {}) {
  const prepared = await prepareUserBinding(db, userId, input, deps);
  return persistUserBinding(db, userId, prepared);
}

async function deleteUserBinding(db, userId, id) {
  await ensureGithubActionsBindingSchema(db);
  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId) || numericId < 1) return false;
  const result = await db.query('DELETE FROM github_actions_bindings WHERE id = $1 AND user_id = $2', [numericId, userId]);
  return result.rowCount > 0;
}

// 解析请求方 audience：必须与配置的公网 origin 严格一致，防止打到错误环境。
function resolveAudience(config, req) {
  const base = publicBaseUrl(config, req);
  return base ? audienceFor(base) : '';
}

// 校验用户绑定模式下的 JWT：签名/时间/iss/aud 由 verifyJwt 完成，这里校验仓库与事件范围。
function verifyBindingClaims(claims, policy) {
  if (!claims || typeof claims !== 'object') return { error: 'invalid_token' };
  if (!SUPPORTED_BINDING_EVENTS.has(claims.event_name)) return { error: 'untrusted_event' };
  const repository = cleanString(claims.repository, 255);
  if (!REPOSITORY_RE.test(repository)) return { error: 'trust_policy_denied' };
  const allowed = policy?.allowedRepositories || [];
  if (allowed.length && !allowed.some(item => item.toLowerCase() === repository.toLowerCase())) {
    return { error: 'trust_policy_denied' };
  }
  if (!claims.ref || !/^refs\/heads\/[^/\s].*/.test(claims.ref) || claims.ref.includes('..')) {
    return { error: 'trust_policy_denied' };
  }
  if (typeof claims.sub !== 'string' || !claims.sub.toLowerCase().startsWith(`repo:${repository.toLowerCase()}:`)) {
    return { error: 'trust_policy_denied' };
  }
  if (typeof claims.actor !== 'string' || !claims.actor) return { error: 'untrusted_actor' };
  if (typeof claims.actor_id !== 'string' && typeof claims.actor_id !== 'number') return { error: 'untrusted_actor' };
  const actorId = String(claims.actor_id);
  if (!/^\d+$/.test(actorId)) return { error: 'untrusted_actor' };
  return { ok: true, repository, actorId };
}

// 按 (repository, github actor_id) 查绑定：必须仍关联到该用户的 GitHub 身份，且 Key 可用。
async function resolveBindingForClaims(db, verifiedClaims) {
  await ensureGithubActionsBindingSchema(db);
  const repository = String(verifiedClaims.repository || '');
  const actorId = String(verifiedClaims.actor_id || '');
  const result = await db.query(
    `SELECT b.id AS binding_id, b.workflow_path,
            ak.id AS key_id, ak.user_id,
            b.github_login AS github_login
       FROM github_actions_bindings b
       JOIN users u ON u.id = b.user_id AND u.deleted_at IS NULL
       JOIN api_keys ak ON ak.id = b.api_key_id AND ak.user_id = b.user_id
      WHERE lower(b.repository) = lower($1) AND b.github_actor_id = $2
        AND ak.enabled = TRUE
        AND (ak.expires_at IS NULL OR ak.expires_at > now())
        AND ak.permissions @> '["gateway.chat"]'::jsonb
        AND (ak.schedule_enabled IS DISTINCT FROM TRUE OR (
          (ak.schedule_days IS NULL OR EXTRACT(DOW FROM (now() AT TIME ZONE COALESCE(ak.schedule_timezone, 'UTC')))::int = ANY(ak.schedule_days))
          AND (ak.schedule_on_time IS NULL OR ak.schedule_off_time IS NULL
            OR (ak.schedule_on_time <= ak.schedule_off_time AND (now() AT TIME ZONE COALESCE(ak.schedule_timezone, 'UTC'))::time BETWEEN ak.schedule_on_time AND ak.schedule_off_time)
            OR (ak.schedule_on_time > ak.schedule_off_time AND ((now() AT TIME ZONE COALESCE(ak.schedule_timezone, 'UTC'))::time >= ak.schedule_on_time OR (now() AT TIME ZONE COALESCE(ak.schedule_timezone, 'UTC'))::time <= ak.schedule_off_time))
        ))
        AND (u.suspended_at IS NULL OR (u.suspended_until IS NOT NULL AND u.suspended_until <= now()))
      LIMIT 1`,
    [repository, actorId]
  );
  const row = result.rows[0];
  if (!row) return { error: 'no_binding' };

  const expectedPrefix = `${repository}/${row.workflow_path}@`;
  const workflowRef = String(verifiedClaims.workflow_ref || '');
  if (!workflowRef.startsWith(expectedPrefix) || workflowRef.slice(expectedPrefix.length) !== String(verifiedClaims.ref)) {
    return { error: 'workflow_mismatch' };
  }

  return {
    binding: {
      bindingId: Number(row.binding_id),
      userId: Number(row.user_id),
      apiKeyId: Number(row.key_id),
      workflowPath: row.workflow_path,
      githubLogin: cleanString(row.github_login || '', 100),
    },
  };
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

module.exports = {
  POLICY_KEY,
  DEFAULT_WORKFLOW_PATH,
  SUPPORTED_BINDING_EVENTS,
  ensureGithubActionsBindingSchema,
  resetGithubActionsBindingSchemaCache,
  getAdminPolicy,
  saveAdminPolicy,
  normalizeRepository,
  normalizeRepositoryList,
  normalizeWorkflowPath,
  publicBaseUrl,
  audienceFor,
  getGithubIdentityForUser,
  listUserBindings,
  prepareUserBinding,
  persistUserBinding,
  upsertUserBinding,
  deleteUserBinding,
  resolveAudience,
  resolveGithubLoginNumericId,
  verifyBindingClaims,
  resolveBindingForClaims,
  fingerprint,
};
