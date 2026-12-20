'use strict';

// 云端 Agent Worker 宿主配置：优先读取 settings 表中的 cloud_agent_host，
// 未配置时回退到 CR_CLOUD_AGENT_* 环境变量，兼容已有部署。

const { pool } = require('../models/database');
const Logger = require('../logger');

const SETTINGS_KEY = 'cloud_agent_host';
const CACHE_TTL_MS = 10_000;

const HOST_RE = /^[A-Za-z0-9._-]+(?:@[A-Za-z0-9.-]+)?$/;
const PATH_RE = /^\/[A-Za-z0-9._/-]*$/;
const IMAGE_RE = /^[A-Za-z0-9._/:@-]+$/;

let cache = null;
let cacheAt = 0;
let loadPromise = null;
let hasStoredConfig = false;

function envFlag(value) {
  const raw = String(value || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function envCloudAgentHostConfig() {
  return {
    host: String(process.env.CR_CLOUD_AGENT_HOST || '').trim(),
    rootDir: String(process.env.CR_CLOUD_AGENT_ROOT || '').trim(),
    image: String(process.env.CR_CLOUD_AGENT_IMAGE || 'cr-cloud-agent:local').trim() || 'cr-cloud-agent:local',
    rootless: envFlag(process.env.CR_CLOUD_AGENT_ROOTLESS),
    bloraBinPath: String(process.env.CR_CLOUD_AGENT_BLORA_BIN || '').trim(),
  };
}

function validatePath(value, { allowEmpty }) {
  const text = String(value || '').trim();
  if (!text) return allowEmpty ? { ok: true, value: '' } : { ok: false, error: '路径不能为空' };
  if (text.length > 255 || !PATH_RE.test(text) || text.split('/').includes('..')) {
    return { ok: false, error: '路径必须是合法绝对路径，且不能包含空白或 ..' };
  }
  if (text === '/') return { ok: false, error: '不能使用根目录作为工作区目录' };
  return { ok: true, value: text.replace(/\/+$/, '') || '/' };
}

function validateCloudAgentHostConfig(input = {}) {
  const host = String(input.host || '').trim();
  if (!host || host.length > 200 || host.startsWith('-') || host.includes('..') || !HOST_RE.test(host)) {
    return { ok: false, error: 'SSH 主机格式无效，请使用 user@host 形式' };
  }
  const rootDir = validatePath(input.rootDir, { allowEmpty: false });
  if (!rootDir.ok) return { ok: false, error: `工作区根目录无效：${rootDir.error}` };
  const image = String(input.image || '').trim();
  if (!image || image.length > 120 || image.startsWith('-') || !IMAGE_RE.test(image)) {
    return { ok: false, error: '镜像名称无效' };
  }
  const bloraBinPath = validatePath(input.bloraBinPath, { allowEmpty: true });
  if (!bloraBinPath.ok) return { ok: false, error: `Blora 二进制路径无效：${bloraBinPath.error}` };
  return {
    ok: true,
    value: {
      host,
      rootDir: rootDir.value,
      image,
      rootless: input.rootless === true,
      bloraBinPath: bloraBinPath.value,
    },
  };
}

function parseStoredValue(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function mergeWithEnv(stored, source) {
  const env = envCloudAgentHostConfig();
  const base = stored && typeof stored === 'object' ? stored : {};
  return {
    config: {
      host: typeof base.host === 'string' && base.host ? base.host : (source === 'env' ? env.host : ''),
      rootDir: typeof base.rootDir === 'string' && base.rootDir ? base.rootDir : (source === 'env' ? env.rootDir : ''),
      image: typeof base.image === 'string' && base.image ? base.image : env.image,
      rootless: typeof base.rootless === 'boolean' ? base.rootless : (source === 'env' ? env.rootless : false),
      bloraBinPath: typeof base.bloraBinPath === 'string' && base.bloraBinPath
        ? base.bloraBinPath
        : (source === 'env' ? env.bloraBinPath : ''),
    },
    source,
  };
}

function invalidateCloudAgentHostConfigCache() {
  cache = null;
  cacheAt = 0;
  loadPromise = null;
  hasStoredConfig = false;
}

function currentCloudAgentHostConfig() {
  if (hasStoredConfig && cache) {
    return { ...cache, source: 'settings' };
  }
  return { ...envCloudAgentHostConfig(), source: 'env' };
}

async function loadCloudAgentHostConfig({ db = pool, force = false } = {}) {
  if (!force && cache && Date.now() - cacheAt < CACHE_TTL_MS) return cache;
  if (!force && loadPromise) return loadPromise;
  loadPromise = (async () => {
    let stored = null;
    try {
      const result = await db.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
      stored = parseStoredValue(result.rows[0]?.value);
    } catch (error) {
      Logger.warn?.(`[云端 Worker] 读取宿主配置失败，回退环境变量：${error.message}`);
      stored = null;
    }
    if (stored) {
      const validation = validateCloudAgentHostConfig(stored);
      if (validation.ok) {
        cache = { ...validation.value, source: 'settings' };
        hasStoredConfig = true;
      } else {
        Logger.warn?.(`[云端 Worker] 宿主配置无效，回退环境变量：${validation.error}`);
        cache = { ...envCloudAgentHostConfig(), source: 'env' };
        hasStoredConfig = false;
      }
    } else {
      cache = { ...envCloudAgentHostConfig(), source: 'env' };
      hasStoredConfig = false;
    }
    cacheAt = Date.now();
    return cache;
  })().finally(() => { loadPromise = null; });
  return loadPromise;
}

async function saveCloudAgentHostConfig(input, { db = pool } = {}) {
  const validation = validateCloudAgentHostConfig(input);
  if (!validation.ok) {
    const error = new Error(validation.error);
    error.code = 'invalid_cloud_agent_host_config';
    throw error;
  }
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = CURRENT_TIMESTAMP`,
    [SETTINGS_KEY, JSON.stringify(validation.value)]
  );
  cache = { ...validation.value, source: 'settings' };
  cacheAt = Date.now();
  hasStoredConfig = true;
  return { ...validation.value };
}

function findBloraBinaryCandidates(configuredPath) {
  const candidates = [];
  const seen = new Set();
  const add = (p, label) => {
    const value = String(p || '').trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    candidates.push({ path: value, label });
  };
  if (configuredPath) add(configuredPath, '当前配置');
  add(process.env.CR_CLOUD_AGENT_BLORA_BIN, '环境变量 CR_CLOUD_AGENT_BLORA_BIN');
  add('/opt/cr-cloud-agent/blora', '服务端安装路径');
  add('/data/Blora-Agent/target/release/blora', 'Blora release 构建');
  add('/data/Blora-Agent/target/debug/blora', 'Blora debug 构建');
  const fs = require('node:fs');
  return candidates.map(item => {
    let stat = null;
    try { stat = fs.statSync(item.path); } catch (_) { stat = null; }
    return {
      path: item.path,
      label: item.label,
      exists: !!stat && stat.isFile(),
      executable: !!stat && stat.isFile() && ((stat.mode & 0o111) !== 0),
      size: stat ? stat.size : 0,
      mtime: stat ? stat.mtime.toISOString() : '',
    };
  });
}

module.exports = {
  SETTINGS_KEY,
  envCloudAgentHostConfig,
  validateCloudAgentHostConfig,
  currentCloudAgentHostConfig,
  loadCloudAgentHostConfig,
  saveCloudAgentHostConfig,
  invalidateCloudAgentHostConfigCache,
  findBloraBinaryCandidates,
};
