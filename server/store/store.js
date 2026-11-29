/**
 * 插件商店存储层 —— PostgreSQL 后端
 *
 * 只读写 `plugin_store_*` 前缀的商店业务表，与系统表（plugins/plugin_data/providers/api_keys）
 * 逻辑隔离：不建外键、不 JOIN、不做破坏性迁移。连接复用 server/models/database 的 pool。
 */

const { getPool } = require('./db');
const Logger = require('../logger');


// 商店使用中央站点真实连接池（demo 模式下主连接池为 mock，此处直接取真实池）
const pool = getPool();

const PLUGIN_ID_RE = /^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;

function q(sql, params) {
  return pool.query(sql, params);
}

async function withClient(fn) {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

function validatePluginId(id) {
  if (!id || typeof id !== 'string') return '插件 id 必填';
  if (id.length < 3 || id.length > 128) return '插件 id 长度应在 3–128';
  if (!PLUGIN_ID_RE.test(id)) return '插件 id 格式无效（字母数字与 ._-）';
  return null;
}

function isHttpsUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeSha256(input) {
  if (input == null || input === '') return '';
  const s = String(input).trim().toLowerCase();
  if (!s) return '';
  if (!/^[a-f0-9]{64}$/.test(s)) {
    throw storeError('sha256 必须是 64 位十六进制', 'VALIDATION');
  }
  return s;
}

function buildBloretInstallUrl(plugin) {
  if (!plugin || !plugin.download) {
    throw storeError('缺少 download', 'VALIDATION');
  }
  const x = new URLSearchParams();
  x.set('download', plugin.download);
  for (const k of ['id', 'name', 'version', 'author', 'description', 'sha256']) {
    const v = plugin[k];
    if (v != null && String(v).trim()) x.set(k, String(v).trim());
  }
  x.set('source', 'store');
  return `bloret://plugin/install?${x.toString()}`;
}

function toStoreProposePayload(plugin) {
  const payload = {
    download: plugin.download || '',
    id: plugin.id || '',
    name: plugin.name || '',
    version: plugin.version || '',
    author: plugin.author || plugin.authorUsername || '',
    description: plugin.description || '',
    sha256: plugin.sha256 || '',
    source: 'store',
  };
  Object.keys(payload).forEach((k) => {
    if (k !== 'download' && k !== 'source' && !payload[k]) delete payload[k];
  });
  return payload;
}

function normalizePermissions(input) {
  if (!input) return [];
  if (Array.isArray(input)) return input.map((p) => String(p).trim()).filter(Boolean);
  if (typeof input === 'string') return input.split(/[,，\s]+/).map((p) => p.trim()).filter(Boolean);
  return [];
}

function normalizeTags(input) {
  return normalizePermissions(input);
}

function storeError(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function iso(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function parseScreenshots(raw) {
  if (!raw) return [];
  let arr = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (!item) return null;
      if (typeof item === 'string') {
        const url = item.trim();
        return url ? { url, webpUrl: '' } : null;
      }
      const url = String(item.url || '').trim();
      if (!url) return null;
      return { url, webpUrl: String(item.webpUrl || item.webp_url || '').trim() };
    })
    .filter(Boolean)
    .slice(0, 8);
}

function normalizeScreenshots(input) {
  const list = parseScreenshots(input);
  for (const shot of list) {
    if (!(isHttpsUrl(shot.url) || shot.url.startsWith('/'))) {
      throw storeError('截图 url 必须是 https:// 或站内路径', 'VALIDATION');
    }
    if (shot.webpUrl && !(isHttpsUrl(shot.webpUrl) || shot.webpUrl.startsWith('/'))) {
      throw storeError('截图 webpUrl 必须是 https:// 或站内路径', 'VALIDATION');
    }
  }
  return list;
}

function parsePendingUpdate(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  return {
    name: String(obj.name || '').trim(),
    version: String(obj.version || '').trim(),
    author: String(obj.author || '').trim(),
    description: String(obj.description || '').trim(),
    longDescription: String(obj.longDescription || obj.long_description || '').trim(),
    url: String(obj.url || '').trim(),
    icon: String(obj.icon || '').trim(),
    download: String(obj.download || '').trim(),
    sha256: String(obj.sha256 || '').trim(),
    signature: String(obj.signature || '').trim(),
    signatureKeyId: String(obj.signatureKeyId || obj.signature_key_id || '').trim(),
    signatureAlgorithm: String(obj.signatureAlgorithm || obj.signature_algorithm || '').trim(),
    permissions: Array.isArray(obj.permissions) ? obj.permissions.map((p) => String(p)) : [],
    tags: Array.isArray(obj.tags) ? obj.tags.map((t) => String(t)) : [],
    screenshots: parseScreenshots(obj.screenshots),
    submittedAt: obj.submittedAt ? iso(obj.submittedAt) : null,
  };
}

function editableFieldsFromPlugin(plugin) {
  return {
    name: plugin.name || '',
    version: plugin.version || '',
    author: plugin.author || '',
    description: plugin.description || '',
    longDescription: plugin.longDescription || '',
    url: plugin.url || '',
    icon: plugin.icon || '',
    download: plugin.download || '',
    sha256: plugin.sha256 || '',
    signature: plugin.signature || '',
    signatureKeyId: plugin.signatureKeyId || '',
    signatureAlgorithm: plugin.signatureAlgorithm || '',
    permissions: Array.isArray(plugin.permissions) ? plugin.permissions.slice() : [],
    tags: Array.isArray(plugin.tags) ? plugin.tags.slice() : [],
    screenshots: Array.isArray(plugin.screenshots)
      ? plugin.screenshots.map((s) => ({ url: s.url, webpUrl: s.webpUrl || '' }))
      : [],
  };
}

function rowToPlugin(row) {
  if (!row) return null;
  const pendingUpdate = parsePendingUpdate(row.pending_update);
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    author: row.author || '',
    authorUsername: row.author_username,
    description: row.description || '',
    longDescription: row.long_description || '',
    url: row.url || '',
    icon: row.icon || '',
    download: row.download,
    sha256: row.sha256 || '',
    signature: row.signature || '',
    signatureKeyId: row.signature_key_id || '',
    signatureAlgorithm: row.signature_algorithm || '',
    permissions: Array.isArray(row.permissions) ? row.permissions : [],
    tags: Array.isArray(row.tags) ? row.tags : [],
    screenshots: parseScreenshots(row.screenshots),
    status: row.status,
    rejectReason: row.reject_reason || '',
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    reviewedAt: iso(row.reviewed_at),
    reviewedBy: row.reviewed_by || null,
    installCount: Number(row.install_count || 0),
    ratingAvg: Number(row.rating_avg || 0),
    ratingCount: Number(row.rating_count || 0),
    featured: !!row.featured,
    pendingUpdate,
    hasPendingUpdate: !!pendingUpdate,
  };
}

function publicView(plugin, opts = {}) {
  if (!plugin) return null;
  const includePending = !!opts.includePending;
  const view = {
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    author: plugin.author,
    authorUsername: plugin.authorUsername,
    description: plugin.description,
    longDescription: plugin.longDescription || '',
    url: plugin.url || '',
    icon: plugin.icon || '',
    download: plugin.download,
    sha256: plugin.sha256 || '',
    signature: plugin.signature || '',
    signatureKeyId: plugin.signatureKeyId || '',
    signatureAlgorithm: plugin.signatureAlgorithm || '',
    permissions: plugin.permissions || [],
    tags: plugin.tags || [],
    screenshots: plugin.screenshots || [],
    status: plugin.status,
    rejectReason: plugin.rejectReason || '',
    createdAt: plugin.createdAt,
    updatedAt: plugin.updatedAt,
    reviewedAt: plugin.reviewedAt,
    installCount: plugin.installCount || 0,
    ratingAvg: Number(plugin.ratingAvg || 0),
    ratingCount: Number(plugin.ratingCount || 0),
    featured: !!plugin.featured,
  };
  if (includePending) {
    view.hasPendingUpdate = !!plugin.hasPendingUpdate;
    view.pendingUpdate = plugin.pendingUpdate || null;
  }
  return view;
}

function canSeePending(plugin, user) {
  if (!plugin || !user) return false;
  if (user.admin) return true;
  if (user.username && user.username === plugin.authorUsername) return true;
  return false;
}

function toLauncherManifest(plugin) {
  return {
    name: plugin.name,
    master: plugin.author || plugin.authorUsername || 'unknown',
    download: plugin.download,
    version: plugin.version,
  };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS plugin_store_plugins (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  author_username TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '',
  download TEXT NOT NULL,
  permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  reject_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ NULL,
  reviewed_by TEXT NULL,
  install_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_ps_plugins_status ON plugin_store_plugins (status);
CREATE INDEX IF NOT EXISTS idx_ps_plugins_author ON plugin_store_plugins (author_username);
CREATE INDEX IF NOT EXISTS idx_ps_plugins_updated ON plugin_store_plugins (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ps_plugins_tags ON plugin_store_plugins USING GIN (tags);
`;

const SCHEMA_EXTRA_SQL = `
ALTER TABLE plugin_store_plugins
  ADD COLUMN IF NOT EXISTS screenshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS rating_avg NUMERIC(3,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rating_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS long_description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS featured BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sha256 TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS signature TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS signature_key_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS signature_algorithm TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pending_update JSONB NULL;

CREATE TABLE IF NOT EXISTS plugin_store_ratings (
  plugin_id TEXT NOT NULL REFERENCES plugin_store_plugins(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  stars SMALLINT NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plugin_id, username)
);
CREATE INDEX IF NOT EXISTS idx_ps_ratings_plugin ON plugin_store_ratings (plugin_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS plugin_store_rating_replies (
  id BIGSERIAL PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  rating_username TEXT NOT NULL,
  username TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ps_replies_body_len CHECK (char_length(body) BETWEEN 1 AND 500),
  CONSTRAINT ps_replies_rating_fk
    FOREIGN KEY (plugin_id, rating_username)
    REFERENCES plugin_store_ratings (plugin_id, username)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ps_replies_rating ON plugin_store_rating_replies (plugin_id, rating_username, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_ps_replies_plugin ON plugin_store_rating_replies (plugin_id, created_at DESC);
`;

const { listPlugins, getPlugin, listRelated } = require('./catalog').createCatalog({ q, rowToPlugin, publicView });
const { createPlugin, updatePlugin, reviewPlugin, incrementInstall } = require('./submissions').createSubmissions({ q, getPlugin, validatePluginId, isHttpsUrl, normalizeScreenshots, normalizePermissions, normalizeTags, normalizeSha256, storeError, canSeePending, editableFieldsFromPlugin, rowToPlugin, publicView, Logger });

async function ensureSchema() {
  await q(SCHEMA_SQL);
  await q(SCHEMA_EXTRA_SQL);
  Logger.info('[store] plugin_store_* 表已就绪');
}

/**
 * 初始化（幂等）：建表 + 可选填充演示数据
 * @param {{seedDemo?: boolean}} opts
 */
async function init(opts = {}) {
  await ensureSchema();
  if (opts.seedDemo !== false) {
    await seedDemoIfEmpty();
  }
  Logger.info('[store] 插件商店存储层就绪 (PostgreSQL)');
}

const DEMO_PLUGINS = [
  {
    id: 'demo-hello-crewrouter',
    name: 'Demo Hello CrewRouter',
    version: '0.1.0',
    author: 'CrewRouter Demo',
    authorUsername: 'demo',
    description: '一个演示插件，展示商店浏览与详情页。',
    longDescription:
      '这是插件商店的演示数据，用于验证列表、详情、安装深链、评分等流程。真实插件可通过「提交插件」上架，经管理员审核后公开。',
    url: '',
    icon: '',
    download: 'https://example.com/releases/demo-hello-crewrouter.zip',
    sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    permissions: ['gateway:observe'],
    tags: ['demo', 'hello'],
    screenshots: [],
    status: 'approved',
    installCount: 12,
    featured: true,
  },
  {
    id: 'demo-theme-aurora',
    name: 'Aurora 主题',
    version: '1.2.0',
    author: 'CrewRouter Demo',
    authorUsername: 'demo',
    description: '极光风格主题插件，演示主题注册能力。',
    longDescription: '演示「主题」类插件的商店展示。',
    url: '',
    icon: '',
    download: 'https://example.com/releases/demo-theme-aurora.zip',
    sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    permissions: ['themes:register'],
    tags: ['theme', 'ui'],
    screenshots: [],
    status: 'approved',
    installCount: 5,
    featured: false,
  },
  {
    id: 'demo-tools-butler',
    name: 'Tools Butler',
    version: '0.3.1',
    author: 'CrewRouter Demo',
    authorUsername: 'demo',
    description: '工具类插件，批量处理网关数据。',
    longDescription: '演示工具类插件在商店中的展示。',
    url: '',
    icon: '',
    download: 'https://example.com/releases/demo-tools-butler.zip',
    sha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
    permissions: ['cron:register'],
    tags: ['tools', 'cron'],
    screenshots: [],
    status: 'pending',
    installCount: 0,
    featured: false,
  },
];

async function seedDemoIfEmpty() {
  const res = await q('SELECT COUNT(*)::int AS c FROM plugin_store_plugins');
  const count = res.rows[0] && res.rows[0].c;
  if (count > 0) return;
  for (const p of DEMO_PLUGINS) {
    await q(
      `INSERT INTO plugin_store_plugins (
        id, name, version, author, author_username, description, long_description,
        url, icon, download, sha256, permissions, tags, screenshots, status, install_count, featured
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17)
      ON CONFLICT (id) DO NOTHING`,
      [
        p.id, p.name, p.version, p.author, p.authorUsername, p.description, p.longDescription,
        p.url, p.icon, p.download, p.sha256, JSON.stringify(p.permissions), JSON.stringify(p.tags),
        JSON.stringify(p.screenshots), p.status, p.installCount, p.featured,
      ]
    );
  }
  Logger.info('[store] 已填充演示数据', DEMO_PLUGINS.length, '条');
}





function canViewPlugin(plugin, user) {
  if (!plugin) return false;
  if (plugin.status === 'approved') return true;
  if (!user) return false;
  if (user.admin) return true;
  if (user.username === plugin.authorUsername) return true;
  return false;
}









const { recomputeRatingStats, ratingRowToPublic, replyRowToPublic, listRepliesForRatings, listRatings, getUserRating, upsertRating, deleteRating, createRatingReply, deleteRatingReply } = require('./ratings').createRatings({ q, withClient, getPlugin, storeError, iso });



/** 清理验证期间写入的测试数据（仅操作 plugin_store_* 表；按传入条件或全表清空） */
async function clearAllData() {
  await q('DELETE FROM plugin_store_rating_replies');
  await q('DELETE FROM plugin_store_ratings');
  await q('DELETE FROM plugin_store_plugins');
  Logger.info('[store] 已清空 plugin_store_* 表数据（保留表结构）');
}

// ---------- 插件包信息（供实例拉取 / 商店详情「行为」展示） ----------
const listInstallTargets = require('./install-targets').createInstallTargets({ q, iso });

const getPluginPackageInfo = require('./package-info').createPackageInfo({ getPlugin, normalizeSha256, storeError });

module.exports = {
  init,
  ensureSchema,
  listPlugins,
  getPlugin,
  canViewPlugin,
  canSeePending,
  createPlugin,
  updatePlugin,
  reviewPlugin,
  incrementInstall,
  listRatings,
  getUserRating,
  upsertRating,
  deleteRating,
  createRatingReply,
  deleteRatingReply,
  listRelated,
  publicView,
  toLauncherManifest,
  buildBloretInstallUrl,
  toStoreProposePayload,
  validatePluginId,
  isHttpsUrl,
  clearAllData,
  getPluginPackageInfo,
  listInstallTargets,
  DEMO_PLUGINS,
};
