'use strict';
const { pool } = require('../../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../../middleware/auth');
const Logger = require('../../../logger');
const { fetchProvidersIndex, lookupProvider } = require('../../../provider-lookup');
const proxyPool = require('../../../proxy-pool');
const { ACTIONS, logAction, auditMiddleware } = require('../../../utils/audit-log');
const { encryptSecret, decryptSecret } = require('../../../utils/secret-crypto');
const { validateUrl, validateProviderUrl, upstreamUrl, cleanBaseUrl: normalizeUpstreamBaseUrl } = require('../../../utils/url-validator');
const { normalizeProviderEndpoints, normalizeEndpointsInput } = require('../../../utils/provider-endpoints');
const { queryProviderQuota, queryProviderQuotaPerKey, saveQuotaSnapshot } = require('../../../utils/provider-quota');
const { getUserPersonalTeam } = require('../shared');

function safeParseQuotaSnapshot(text) {
  try { return JSON.parse(text); } catch { return null; }
}

async function quotaSnapshotResponse(provider, cached, history) {
  const snapshot = typeof provider.quota_last_result === 'string'
    ? safeParseQuotaSnapshot(provider.quota_last_result) : provider.quota_last_result;
  const valid = await pool.query(`SELECT MAX(last_valid_at) AS last_valid_at
    FROM provider_quota_account_providers WHERE provider_id = $1 AND active = TRUE AND legacy = FALSE`, [provider.id]);
  return {
    id: provider.id, name: provider.name, quota: snapshot || null,
    keys: Array.isArray(snapshot?.keys) ? snapshot.keys : [], aggregated: snapshot?.aggregated || null,
    cached, checked_at: provider.quota_last_checked_at, last_attempt_at: provider.quota_last_checked_at,
    last_valid_at: valid.rows[0]?.last_valid_at || snapshot?.last_valid_at || null,
    status: provider.quota_last_ok ? (snapshot?.status || 'success') : 'failed',
    coverage: snapshot?.coverage || null,
    stale: !provider.quota_last_ok, ...(provider.quota_last_ok ? {} : { error: '额度查询失败或尚未刷新' }),
    ...(history ? { history: { recorded: history.recorded === true, ...(history.recorded ? {} : { error: 'history_write_failed' }) } } : {})
  };
}

async function fetchModelsFromBase(provider, baseUrlRaw, headers) {
  const baseUrl = baseUrlRaw?.replace(/\/+$/, '');
  if (!baseUrl) return null;
  const customModelsUrl = provider.models_url?.replace(/\/+$/, '') || '';
  const isGemini = ['gemini', 'google'].includes(String(provider.format || '').toLowerCase());
  if (isGemini && headers) {
    const auth = String(headers.Authorization || '');
    if (auth.startsWith('Bearer ')) {
      delete headers.Authorization;
      headers['x-goog-api-key'] = auth.slice('Bearer '.length);
    } else if (!headers['x-goog-api-key'] && provider.api_key) {
      headers['x-goog-api-key'] = decryptSecret(provider.api_key);
    }
  }

  const candidateUrls = [];
  if (customModelsUrl) {
    candidateUrls.push(customModelsUrl.startsWith('http') ? customModelsUrl : `${baseUrl}${customModelsUrl.startsWith('/') ? '' : '/'}${customModelsUrl}`);
  }
  const cleanBaseUrl = normalizeUpstreamBaseUrl(baseUrl)
    .replace(/\/(completions|embeddings)\/?$/i, '')
    .replace(/\/+$/, '');
  candidateUrls.push(upstreamUrl(cleanBaseUrl, '/models', isGemini ? '/v1beta' : '/v1'));
  if (!/\/v\d+(?:[a-z]+\d*)?\/?$/i.test(cleanBaseUrl)) {
    candidateUrls.push(`${cleanBaseUrl}/${isGemini ? 'v1beta/' : ''}models`);
  }

  for (const modelsUrl of [...new Set(candidateUrls)]) {
    Logger.info(`[用户刷新模型] 尝试: ${modelsUrl}`);
    try {
      const urlCheck = await validateProviderUrl(modelsUrl);
      if (!urlCheck.ok) {
        Logger.warn(`[用户刷新模型] SSRF 校验拒绝: ${modelsUrl} - ${urlCheck.error}`);
        continue;
      }
      const response = await proxyPool.pinnedFetchValidated(urlCheck, { headers, signal: AbortSignal.timeout(15000), redirect: 'manual' });
      if (!response.ok) continue;
      const data = await response.json();
      const models = data.data || data.models || [];
      if (models.length > 0) {
        return isGemini
          ? models.map(m => ({
            ...m,
            id: String(m.name || m.id || '').replace(/^models\//, ''),
            name: m.displayName || m.name || m.id
          }))
          : models;
      }
    } catch (e) {
      Logger.warn(`[用户刷新模型] ${modelsUrl} 失败: ${e.message}`);
    }
  }
  return null;
}

module.exports = { pool, requireAuth, requireProviderAccessContext, Logger, fetchProvidersIndex, lookupProvider, proxyPool, ACTIONS, logAction, auditMiddleware, encryptSecret, decryptSecret, validateUrl, validateProviderUrl, upstreamUrl, normalizeUpstreamBaseUrl, normalizeProviderEndpoints, normalizeEndpointsInput, queryProviderQuota, queryProviderQuotaPerKey, saveQuotaSnapshot, getUserPersonalTeam, safeParseQuotaSnapshot, quotaSnapshotResponse, fetchModelsFromBase };
