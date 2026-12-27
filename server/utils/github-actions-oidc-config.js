'use strict';

/**
 * GitHub Actions OIDC 策略配置：数据库 settings 表优先，回退 config.json / 环境变量。
 * 不缓存策略内容（兑换请求本身已限流），因此后台保存后立即对所有实例生效。
 */
const { pool } = require('../models/database');
const config = require('../config-loader');
const Logger = require('../logger');
const githubOidc = require('./github-oidc');

const SETTINGS_KEY = 'github_actions_oidc';

function defaultQuery(sql, params) {
  return pool.query(sql, params);
}

async function readStoredPolicy(queryFn = defaultQuery) {
  const result = await queryFn('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
  const row = result?.rows?.[0];
  if (!row) return null;
  let raw = row.value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

async function saveStoredPolicy(value, queryFn = defaultQuery) {
  await queryFn(
    'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
    [SETTINGS_KEY, JSON.stringify(value)]
  );
  return value;
}

async function deleteStoredPolicy(queryFn = defaultQuery) {
  await queryFn('DELETE FROM settings WHERE key = $1', [SETTINGS_KEY]);
}

async function getEffectiveTrustPolicy(options = {}) {
  const appConfig = options.config || config;
  const queryFn = options.queryFn || defaultQuery;
  return githubOidc.getEffectiveTrustPolicy(appConfig, () => readStoredPolicy(queryFn));
}

function toStringList(value) {
  const items = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(/[\n,]+/) : []);
  return items.map(item => String(item).trim()).filter(Boolean);
}

function buildAdminView(storedRaw, source, appConfig = config) {
  const raw = storedRaw && typeof storedRaw === 'object' ? storedRaw : (appConfig.githubActionsOidc || {});
  const policy = githubOidc.getTrustPolicy({ ...appConfig, githubActionsOidc: raw });
  const publicOrigin = String(appConfig.app?.publicOrigin || '').trim().replace(/\/$/, '');
  return {
    enabled: raw.enabled === true,
    userId: raw.userId ?? '',
    eventNames: githubOidc.normalizeEventNames(raw),
    repositories: toStringList(raw.repositories),
    refs: toStringList(raw.refs),
    workflows: toStringList(raw.workflows),
    subjects: toStringList(raw.subjects),
    rateLimit: raw.rateLimit || '',
    publicOrigin,
    audience: publicOrigin ? `${publicOrigin}/oauth/github-actions` : '',
    source: storedRaw ? source : 'config',
    active: !!policy,
  };
}

async function getAdminView(options = {}) {
  const appConfig = options.config || config;
  const queryFn = options.queryFn || defaultQuery;
  let storedRaw = null;
  try {
    storedRaw = await readStoredPolicy(queryFn);
  } catch (error) {
    Logger.warn(`[GitHub Actions OIDC] 读取 settings 失败，回退 config: ${error.message}`);
  }
  return buildAdminView(storedRaw, 'settings', appConfig);
}

module.exports = {
  SETTINGS_KEY,
  readStoredPolicy,
  saveStoredPolicy,
  deleteStoredPolicy,
  getEffectiveTrustPolicy,
  getAdminView,
  buildAdminView,
};
