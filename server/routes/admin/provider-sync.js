'use strict';

// 管理端 子路由：provider-sync

const express = require('express');

const router = express.Router();

const { clearDisabledModelBindings, invalidateModelKeyCaches } = require('../../utils/model-access-cleanup');
const crypto = require('crypto');
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  normalizeProviderKeyEntries,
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
const { fetchUpstreamModelsForProvider } = require('../../utils/provider-model-fetch');
const { attachModelSeriesIcons, fillMissingModelSeries } = require('../../utils/model-series');

/**
 * 从上游拉取供应商模型列表（自定义 models_url + 多路径回退）
 * @param {object} provider - providers 表行
 * @returns {Promise<{ ok: true, models: Array<{id,name}>, succeededUrl: string, attempts: any[] }
 *          | { ok: false, error: string, status?: number, attempts?: any[] }>}
 */
/**
 * 查询某供应商本地模型，并与上游 ID 集合对比，得到已下架模型列表
 * @param {string} providerId
 * @param {Set<string>|string[]} upstreamIds
 */
async function findStaleModelsForProvider(providerId, upstreamIds) {
  const providerResult = await pool.query('SELECT name, base_url FROM providers WHERE id = $1', [providerId]);
  const providerName = providerResult.rows[0]?.name || '';
  const providerBaseUrl = providerResult.rows[0]?.base_url || '';
  const upstreamSet = upstreamIds instanceof Set
    ? upstreamIds
    : new Set((upstreamIds || []).map(String));
  const existingResult = await pool.query(
    'SELECT id, name, upstream_model_id, alias, enabled, series, icon_url FROM models WHERE provider = $1',
    [providerId]
  );
  const existingModels = existingResult.rows.map(r => ({
    id: r.upstream_model_id || r.id,
    model_id: r.id,
    name: r.name || r.upstream_model_id || r.id,
    alias: r.alias || '',
    systemId: r.id,
    enabled: r.enabled,
    series: r.series || '',
    icon_url: r.icon_url || '',
    upstream_model_id: r.upstream_model_id || '',
    provider_name: providerName,
    provider_base_url: providerBaseUrl
  }));
  await attachModelSeriesIcons(pool, existingModels);
  const existingModelsById = new Map(existingModels.map(model => [String(model.systemId), model]));
  const existingById = new Map();
  existingResult.rows.forEach(r => {
    const key = r.upstream_model_id || r.id;
    const model = existingModelsById.get(String(r.id));
    existingById.set(key, {
      id: r.id,
      model_id: r.id,
      upstream_model_id: r.upstream_model_id || '',
      systemId: r.id,
      enabled: r.enabled,
      name: model?.name || r.name || r.upstream_model_id || r.id,
      alias: model?.alias || '',
      series: model?.series || '',
      icon_url: model?.icon_url || '',
      series_icon_url: model?.series_icon_url || '',
      provider_name: providerName,
      provider_base_url: providerBaseUrl
    });
  });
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
    if (provider.gateway_id) {
      return res.status(400).json({ error: '该供应商来自网关系统，模型目录由网关统一同步' });
    }
    const fetchResult = await fetchUpstreamModelsForProvider(provider);
    if (!fetchResult.ok) {
      return res.status(fetchResult.status || 502).json({
        error: fetchResult.error,
        debug: { attempts: fetchResult.attempts || [] }
      });
    }

    const models = fetchResult.models;
    const enrichedModels = models.map(model => ({
      ...model,
      provider_name: provider.name,
      provider_base_url: provider.base_url || '',
      upstream_model_id: model.id
    }));
    await attachModelSeriesIcons(pool, enrichedModels);
    const { existingById, existingModels, existingIds } = await findStaleModelsForProvider(
      req.params.id,
      enrichedModels.map(m => m.id)
    );

    Logger.info(
      `[获取供应商模型] 供应商 ${provider.name}: 上游 ${enrichedModels.length} 个, 已添加 ${existingIds.length} 个`
    );
    return res.json({
      models: enrichedModels,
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
    if (provider.gateway_id) {
      return res.status(400).json({ error: '该供应商来自网关系统，模型目录由网关统一同步' });
    }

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
      if (provider.gateway_id) {
        skippedProviders++;
        details.push({
          provider_id: provider.id,
          provider_name: provider.name,
          ok: false,
          error: '网关子供应商由网关统一同步',
          deleted: 0
        });
        continue;
      }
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
    if (snapshot.gateway_id) {
      return res.status(400).json({ error: '该供应商来自网关系统，模型目录由网关统一同步' });
    }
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
    const provider = locked.rows[0];
    const existingResult = await client.query(
      'SELECT id, name, upstream_model_id, alias, enabled, series, icon_url FROM models WHERE provider = $1 ORDER BY id FOR UPDATE', [providerId]
    );
    const existingByUpstream = new Map();
    for (const row of existingResult.rows) {
      const key = row.upstream_model_id || row.id;
      if (existingByUpstream.has(key)) throw Object.assign(new Error('供应商存在重复上游模型映射，请先对账'), { status: 409 });
      existingByUpstream.set(key, {
        id: row.id,
        model_id: row.id,
        upstream_model_id: row.upstream_model_id || '',
        systemId: row.id,
        enabled: row.enabled,
        name: row.name,
        alias: row.alias || '',
        series: row.series || '',
        icon_url: row.icon_url || '',
        provider_name: provider.name || '',
        provider_base_url: provider.base_url || ''
      });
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
        const added = {
          id,
          model_id: id,
          upstream_model_id: modelId,
          name: modelId,
          alias: '',
          series: '',
          icon_url: '',
          provider_name: provider.name || '',
          provider_base_url: provider.base_url || ''
        };
        existingByUpstream.set(modelId, added);
        addedModels.push(added);
        frontierCandidateIds.push(id);
      }
    }
    if (addedModels.length) {
      await fillMissingModelSeries(client, addedModels, { inTransaction: true });
      for (const added of addedModels) {
        const existing = existingByUpstream.get(added.upstream_model_id);
        if (existing) existing.series = added.series || existing.series || '';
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
    if (addedModels.length) {
      try {
        require('../../utils/automatic-billing-rates').scheduleNewModelsAutomaticBillingRates(addedModels.map(m => m.id), { db: pool });
      } catch (rateErr) {
        Logger.warn('[同步模型] 新模型自动倍率调度失败: ' + rateErr.message);
      }
    }
    const selectedModels = selectedIds.map(upstreamId => ({
      id: existingByUpstream.get(upstreamId).systemId,
      model_id: existingByUpstream.get(upstreamId).systemId,
      upstream_model_id: upstreamId,
      name: existingByUpstream.get(upstreamId).name || upstreamId,
      alias: existingByUpstream.get(upstreamId).alias || '',
      series: existingByUpstream.get(upstreamId).series || '',
      icon_url: existingByUpstream.get(upstreamId).icon_url || '',
      provider_name: existingByUpstream.get(upstreamId).provider_name || provider.name || '',
      provider_base_url: existingByUpstream.get(upstreamId).provider_base_url || provider.base_url || ''
    }));
    await attachModelSeriesIcons(pool, addedModels);
    await attachModelSeriesIcons(pool, selectedModels);
    for (const model of addedModels) model.series_icon_url = model.series_icon_url || '';
    for (const model of selectedModels) model.series_icon_url = model.series_icon_url || '';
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
