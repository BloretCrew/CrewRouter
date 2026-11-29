'use strict';

// 管理端 子路由：provider-sync

const express = require('express');

const router = express.Router();

const { clearDisabledModelBindings, invalidateModelKeyCaches } = require('../../utils/model-access-cleanup');
const crypto = require('crypto');
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const proxyPool = require('../../proxy-pool');
const { validateUrl, upstreamUrl } = require('../../utils/url-validator');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  normalizeProviderKeyEntries,
  getPrimaryApiKey,
  getApiKeySelectMode,
  normalizeKeysInput,
  toStorageFields,
  countProviderApiKeys
} = require('../../utils/provider-keys');
const {
  normalizeProviderEndpoints,
  countProviderEndpoints,
  normalizeEndpointsInput
} = require('../../utils/provider-endpoints');
const { addModelsToFrontierTeams: addModelsToFrontierTeamsIfEnabled } = require('../../utils/frontier-auto-add');
const {
  generateDefaultQuotaScript,
  queryProviderQuota,
  queryProviderQuotaPerKey,
  saveQuotaSnapshot,
  normalizeQuotaScheduleInterval
} = require('../../utils/provider-quota');

const { purgeModelsCompletely } = require('./shared');

/**
 * 从上游拉取供应商模型列表（自定义 models_url + 多路径回退）
 * @param {object} provider - providers 表行
 * @returns {Promise<{ ok: true, models: Array<{id,name}>, succeededUrl: string, attempts: any[] }
 *          | { ok: false, error: string, status?: number, attempts?: any[] }>}
 */
async function fetchUpstreamModelsForProvider(provider) {
  const primaryKey = getPrimaryApiKey(provider);
  const endpoints = normalizeProviderEndpoints(provider).filter(e => e.enabled !== false);
  if (!endpoints.length) {
    return { ok: false, error: '供应商未配置 Base URL', status: 400 };
  }
  // 多端点：逐个端点取模型列表并合并。cleanup/sync 会据此删除本地模型，
  // 只看主端点会把仅存在于附加端点上的模型误判为已下架。
  const merged = new Map();
  const attempts = [];
  const succeededUrls = [];
  let firstSucceededUrl = null;
  let lastError = null;

  for (const endpoint of endpoints) {
    const result = await fetchUpstreamModelsFromBase(provider, endpoint.url, primaryKey);
    if (Array.isArray(result.attempts)) {
      attempts.push(...result.attempts.map(a => ({ ...a, endpoint: endpoint.url, endpoint_format: endpoint.format })));
    }
    if (result.ok) {
      succeededUrls.push(result.succeededUrl);
      if (!firstSucceededUrl) firstSucceededUrl = result.succeededUrl;
      for (const model of result.models) {
        if (!merged.has(model.id)) merged.set(model.id, model);
      }
    } else {
      lastError = result.error || lastError;
    }
  }

  if (succeededUrls.length === 0) {
    const errorMsg = attempts.map(a => `${a.url}: ${a.error || a.status}`).join('; ');
    Logger.error(`[获取供应商模型] 所有路径失败: ${errorMsg}`);
    return { ok: false, error: lastError || '所有模型列表路径均失败', status: 502, attempts };
  }
  return { ok: true, models: [...merged.values()], succeededUrl: firstSucceededUrl, succeededUrls, attempts };
}

/** 针对单个 Base URL 尝试模型列表（models_url 覆盖 + /models 推断） */
async function fetchUpstreamModelsFromBase(provider, baseUrlRaw, apiKey) {
  const baseUrl = baseUrlRaw?.replace(/\/+$/, '');
  const customModelsUrl = provider.models_url?.replace(/\/+$/, '') || '';

  if (!baseUrl) {
    return { ok: false, error: '供应商未配置 Base URL', status: 400 };
  }

  const isGemini = ['gemini', 'google'].includes(String(provider.format || '').toLowerCase());
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    if (isGemini) headers['x-goog-api-key'] = apiKey;
    else headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const candidateUrls = [];
  if (customModelsUrl) {
    candidateUrls.push(
      customModelsUrl.startsWith('http')
        ? customModelsUrl
        : `${baseUrl}${customModelsUrl.startsWith('/') ? '' : '/'}${customModelsUrl}`
    );
  }

  const cleanBaseUrl = baseUrl
    .replace(/\/(chat\/completions|completions|messages|responses|embeddings)\/?$/, '')
    .replace(/\/+$/, '');

  candidateUrls.push(upstreamUrl(cleanBaseUrl, '/models', isGemini ? '/v1beta' : '/v1'));
  if (!/\/v\d+(?:[a-z]+\d*)?\/?$/i.test(cleanBaseUrl)) {
    candidateUrls.push(`${cleanBaseUrl}/${isGemini ? 'v1beta/' : ''}models`);
  }
  const uniqueUrls = [...new Set(candidateUrls)];

  const attempts = [];
  for (const modelsUrl of uniqueUrls) {
    const urlCheck = await validateUrl(modelsUrl);
    if (!urlCheck.ok) {
      Logger.warn(`[获取供应商模型] SSRF 拦截: ${modelsUrl} - ${urlCheck.error}`);
      continue;
    }

    Logger.info(`[获取供应商模型] 尝试: ${modelsUrl}`);
    const attempt = { url: modelsUrl };
    try {
      const response = await proxyPool.pinnedFetchValidated(urlCheck, {
        headers,
        signal: AbortSignal.timeout(15000),
        redirect: 'manual'
      });
      attempt.status = response.status;
      attempt.contentType = response.headers.get('content-type') || '';

      const text = await response.text();
      attempt.bodyPreview = text.substring(0, 500);

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        attempt.error = '非 JSON 响应';
        attempts.push(attempt);
        Logger.warn(`[获取供应商模型] ${modelsUrl} 返回非 JSON`);
        continue;
      }

      if (!response.ok) {
        const msg = data.error?.message || data.message || JSON.stringify(data.error || data);
        attempt.error = `HTTP ${response.status}: ${msg}`;
        attempts.push(attempt);
        Logger.warn(`[获取供应商模型] ${modelsUrl} 返回 ${response.status}`);
        continue;
      }

      const models = (data.data || data.models || []).map(m => ({
        id: isGemini ? String(m.name || m.id || '').replace(/^models\//, '') : m.id,
        name: m.displayName || m.name || m.id
      }));

      attempt.success = true;
      attempt.modelCount = models.length;
      attempts.push(attempt);

      Logger.info(`[获取供应商模型] 成功: ${modelsUrl}, ${models.length} 个模型`);
      return { ok: true, models, succeededUrl: modelsUrl, attempts };
    } catch (fetchError) {
      attempt.error = fetchError.message;
      attempts.push(attempt);
      Logger.warn(`[获取供应商模型] ${modelsUrl} 请求失败: ${fetchError.message}`);
    }
  }

  return { ok: false, error: '所有模型列表路径均失败', status: 502, attempts };
}

/**
 * 查询某供应商本地模型，并与上游 ID 集合对比，得到已下架模型列表
 * @param {string} providerId
 * @param {Set<string>|string[]} upstreamIds
 */
async function findStaleModelsForProvider(providerId, upstreamIds) {
  const upstreamSet = upstreamIds instanceof Set
    ? upstreamIds
    : new Set((upstreamIds || []).map(String));
  const existingResult = await pool.query(
    'SELECT id, name, upstream_model_id, enabled FROM models WHERE provider = $1',
    [providerId]
  );
  const existingById = new Map();
  existingResult.rows.forEach(r => {
    const key = r.upstream_model_id || r.id;
    existingById.set(key, { systemId: r.id, enabled: r.enabled });
  });
  const existingModels = existingResult.rows.map(r => ({
    id: r.upstream_model_id || r.id,
    name: r.name || r.upstream_model_id || r.id,
    systemId: r.id,
    enabled: r.enabled
  }));
  const staleModels = existingModels.filter(m => !upstreamSet.has(m.id));
  return {
    existingById,
    existingModels,
    existingIds: [...existingById.keys()],
    staleModels
  };
}

// 获取供应商模型列表（支持自定义 models_url 和多路径回退）
router.get('/providers/:id/fetch-models', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const providerResult = await pool.query('SELECT * FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }
    const provider = providerResult.rows[0];
    const fetchResult = await fetchUpstreamModelsForProvider(provider);
    if (!fetchResult.ok) {
      return res.status(fetchResult.status || 502).json({
        error: fetchResult.error,
        debug: { attempts: fetchResult.attempts || [] }
      });
    }

    const models = fetchResult.models;
    const { existingById, existingModels, existingIds } = await findStaleModelsForProvider(
      req.params.id,
      models.map(m => m.id)
    );

    Logger.info(
      `[获取供应商模型] 供应商 ${provider.name}: 上游 ${models.length} 个, 已添加 ${existingIds.length} 个`
    );
    return res.json({
      models,
      existingIds,
      existingModels,
      existingById: Object.fromEntries(existingById),
      provider_name: provider.name,
      debug: { attempts: fetchResult.attempts, succeededUrl: fetchResult.succeededUrl }
    });
  } catch (error) {
    Logger.error('[获取供应商模型] 错误:', error);
    res.status(500).json({ error: '获取模型列表失败: ' + error.message });
  }
});

/**
 * 清理单个供应商的已下架模型（本地有、上游列表无）
 * 必须先成功拉取上游列表，避免网络失败时误删全部模型
 */
router.post('/providers/:id/cleanup-stale-models', requireAuth, requireProviderManager, async (req, res) => {
  const providerId = req.params.id;
  try {
    const providerResult = await pool.query('SELECT * FROM providers WHERE id = $1', [providerId]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }
    const provider = providerResult.rows[0];

    // 可选：前端已识别的 systemId 列表；若提供则只删这些，且仍校验属于本供应商
    const requestedIds = Array.isArray(req.body?.modelIds)
      ? [...new Set(req.body.modelIds.map(String).filter(Boolean))]
      : null;

    const fetchResult = await fetchUpstreamModelsForProvider(provider);
    if (!fetchResult.ok) {
      return res.status(fetchResult.status || 502).json({
        error: `无法拉取上游模型列表，已取消清理: ${fetchResult.error}`,
        debug: { attempts: fetchResult.attempts || [] }
      });
    }

    const { staleModels } = await findStaleModelsForProvider(
      providerId,
      fetchResult.models.map(m => m.id)
    );
    let toDelete = staleModels.map(m => m.systemId);
    if (requestedIds) {
      const staleSet = new Set(toDelete);
      toDelete = requestedIds.filter(id => staleSet.has(id));
    }

    if (toDelete.length === 0) {
      return res.json({
        success: true,
        deleted: 0,
        provider_id: providerId,
        provider_name: provider.name,
        upstreamCount: fetchResult.models.length,
        message: '没有可清理的已下架模型'
      });
    }

    await purgeModelsCompletely(pool, toDelete);
    Logger.info(
      `[清理已下架] 供应商 ${provider.name}(${providerId}): 删除 ${toDelete.length} 个, 上游 ${fetchResult.models.length} 个`
    );
    res.json({
      success: true,
      deleted: toDelete.length,
      deletedIds: toDelete,
      provider_id: providerId,
      provider_name: provider.name,
      upstreamCount: fetchResult.models.length
    });
  } catch (error) {
    Logger.error('[清理已下架] 错误:', error);
    res.status(500).json({ error: '清理失败: ' + error.message });
  }
});

/**
 * 清理所有供应商的已下架模型：逐个拉取上游列表后对比删除
 * 拉取失败的供应商会跳过（不误删）
 */
router.post('/providers/cleanup-stale-models', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const providersResult = await pool.query(
      'SELECT * FROM providers ORDER BY name NULLS LAST, id'
    );
    const providers = providersResult.rows;
    let totalDeleted = 0;
    let successProviders = 0;
    let skippedProviders = 0;
    const details = [];

    for (const provider of providers) {
      const fetchResult = await fetchUpstreamModelsForProvider(provider);
      if (!fetchResult.ok) {
        skippedProviders++;
        details.push({
          provider_id: provider.id,
          provider_name: provider.name,
          ok: false,
          error: fetchResult.error,
          deleted: 0
        });
        continue;
      }

      const { staleModels } = await findStaleModelsForProvider(
        provider.id,
        fetchResult.models.map(m => m.id)
      );
      const toDelete = staleModels.map(m => m.systemId);
      if (toDelete.length > 0) {
        await purgeModelsCompletely(pool, toDelete);
      }
      totalDeleted += toDelete.length;
      successProviders++;
      details.push({
        provider_id: provider.id,
        provider_name: provider.name,
        ok: true,
        deleted: toDelete.length,
        upstreamCount: fetchResult.models.length,
        staleCount: staleModels.length
      });
    }

    Logger.info(
      `[清理全部已下架] 供应商 ${providers.length} 个, 成功 ${successProviders}, 跳过 ${skippedProviders}, 删除模型 ${totalDeleted}`
    );
    res.json({
      success: true,
      deleted: totalDeleted,
      providerCount: providers.length,
      successProviders,
      skippedProviders,
      details
    });
  } catch (error) {
    Logger.error('[清理全部已下架] 错误:', error);
    res.status(500).json({ error: '清理失败: ' + error.message });
  }
});

// 同步供应商模型（一键保存启用/禁用状态）
router.post('/providers/:id/sync-models', requireAuth, requireProviderManager, auditMiddleware(ACTIONS.ADMIN_PROVIDER_SYNC, {
  resourceType: 'provider',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `同步供应商 #${req.params.id} 模型`,
}), async (req, res) => {
  const { enabledModelIds, addOnly = false } = req.body;
  if (typeof addOnly !== 'boolean' || !Array.isArray(enabledModelIds)
      || enabledModelIds.length > 10000
      || enabledModelIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 100 || /[\x00-\x1f\x7f]/.test(id))) {
    return res.status(400).json({ error: '参数错误：请提供有效模型列表及布尔 addOnly' });
  }
  const selectedIds = [...new Set(enabledModelIds.map(id => id.trim()))];
  const providerId = req.params.id;
  let client;
  try {
    const initial = await pool.query('SELECT * FROM providers WHERE id = $1', [providerId]);
    if (!initial.rows.length) return res.status(404).json({ error: '供应商不存在' });
    const snapshot = initial.rows[0];
    // Complete network work before checking out a transaction connection.
    const upstream = await fetchUpstreamModelsForProvider(snapshot);
    if (!upstream.ok) return res.status(upstream.status || 502).json({ error: '无法获取有效上游模型列表，未修改本地配置' });
    if (!Array.isArray(upstream.models) || upstream.models.length > 10000
        || upstream.models.some(model => !model || typeof model.id !== 'string' || !model.id.trim()
          || model.id.length > 100 || /[\x00-\x1f\x7f]/.test(model.id))) {
      return res.status(502).json({ error: '上游模型列表格式无效，未修改本地配置' });
    }
    const available = new Set(upstream.models.map(model => model.id.trim()));
    if (selectedIds.some(id => !available.has(id))) {
      return res.status(409).json({ error: '所选模型已不在上游列表，请刷新后重试' });
    }
    const fingerprint = provider => JSON.stringify([
      provider.base_url, provider.models_url, provider.api_key, provider.api_keys,
      provider.format, provider.enabled, provider.created_by,
      normalizeProviderEndpoints(provider).map(e => [e.url, e.format, e.enabled, e.label]),
    ]);
    const expected = fingerprint(snapshot);
    client = await pool.connect();
    await client.query('BEGIN');
    const locked = await client.query('SELECT * FROM providers WHERE id = $1 FOR UPDATE', [providerId]);
    if (!locked.rows.length) throw Object.assign(new Error('供应商不存在'), { status: 404 });
    if (fingerprint(locked.rows[0]) !== expected) {
      throw Object.assign(new Error('供应商配置已变更，请刷新模型列表后重试'), { status: 409 });
    }
    const existingResult = await client.query(
      'SELECT id, upstream_model_id, enabled FROM models WHERE provider = $1 ORDER BY id FOR UPDATE', [providerId]
    );
    const existingByUpstream = new Map();
    for (const row of existingResult.rows) {
      const key = row.upstream_model_id || row.id;
      if (existingByUpstream.has(key)) throw Object.assign(new Error('供应商存在重复上游模型映射，请先对账'), { status: 409 });
      existingByUpstream.set(key, { systemId: row.id, enabled: row.enabled });
    }
    const addedModels = [];
    const frontierCandidateIds = [];
    let enabled = 0;
    for (const modelId of selectedIds) {
      const existing = existingByUpstream.get(modelId);
      if (existing) {
        if (!existing.enabled) {
          await client.query('UPDATE models SET enabled = TRUE WHERE id = $1', [existing.systemId]);
          frontierCandidateIds.push(existing.systemId);
          enabled++;
        }
      } else {
        const id = crypto.randomUUID();
        await client.query(`INSERT INTO models (id, name, provider, enabled, upstream_model_id)
          VALUES ($1, $2, $3, TRUE, $4)`, [id, modelId, providerId, modelId]);
        existingByUpstream.set(modelId, { systemId: id, enabled: true });
        addedModels.push({ id, upstream_model_id: modelId });
        frontierCandidateIds.push(id);
      }
    }
    const disabledIds = addOnly ? [] : [...existingByUpstream]
      .filter(([upstreamId, model]) => !selectedIds.includes(upstreamId) && model.enabled)
      .map(([, model]) => model.systemId);
    const keyIds = disabledIds.length ? await clearDisabledModelBindings(client, disabledIds) : [];
    if (disabledIds.length) {
      await client.query('DELETE FROM team_models WHERE model_id = ANY($1::text[])', [disabledIds]);
      await client.query('UPDATE models SET enabled = FALSE WHERE id = ANY($1::text[])', [disabledIds]);
    }
    if (frontierCandidateIds.length) {
      await addModelsToFrontierTeamsIfEnabled(client, frontierCandidateIds);
    }
    await client.query('COMMIT');
    // Local cache changes follow successful commit; request-time checks protect
    // other processes without relying on this process's cache eviction.
    try { invalidateModelKeyCaches(keyIds); }
    catch (error) { Logger.warn('[同步模型] 提交后缓存失效失败:', error.message); }
    const selectedModels = selectedIds.map(upstreamId => ({ id: existingByUpstream.get(upstreamId).systemId, upstream_model_id: upstreamId }));
    Logger.info(`[同步模型] 供应商 ${providerId}: 新增 ${addedModels.length}, 启用 ${enabled}, 禁用 ${disabledIds.length}`);
    return res.json({ success: true, added: addedModels.length, enabled, disabled: disabledIds.length, addedModels, selectedModels });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (error.status) return res.status(error.status).json({ error: error.message });
    Logger.error('[同步模型] 错误:', error);
    return res.status(500).json({ error: '同步失败' });
  } finally { if (client) client.release(); }
});

// 获取供应商默认额度查询脚本
router.get('/providers/:id/default-quota-script', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const providerResult = await pool.query('SELECT * FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }
    const provider = providerResult.rows[0];
    const script = generateDefaultQuotaScript(provider);
    res.json({ script });
  } catch (error) {
    Logger.error('[获取默认脚本] 错误:', error);
    res.status(500).json({ error: '获取默认脚本失败' });
  }
});

module.exports = router;
