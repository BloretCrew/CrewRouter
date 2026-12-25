'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, requireProviderAccessContext, Logger, fetchProvidersIndex, lookupProvider, proxyPool, ACTIONS, logAction, auditMiddleware, encryptSecret, decryptSecret, validateProviderUrl, upstreamUrl, normalizeUpstreamBaseUrl, normalizeProviderEndpoints, normalizeEndpointsInput, queryProviderQuota, queryProviderQuotaPerKey, saveQuotaSnapshot, getUserPersonalTeam, safeParseQuotaSnapshot, quotaSnapshotResponse, fetchModelsFromBase } = require('./shared');
const { fillMissingModelSeries } = require('../../../utils/model-series');

router.get('/providers', requireAuth, async (req, res) => {
  try {
    const billingRatesCol = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'billing_rates_url'"
    );
    const billingRatesSelect = billingRatesCol.rows.length ? 'billing_rates_url' : "'' AS billing_rates_url";
    const result = await pool.query(
      `SELECT id, name, format, created_by, ${billingRatesSelect}
         FROM providers
        WHERE ($2::boolean OR enabled = TRUE)
          AND ($2::boolean OR created_by IS NULL OR created_by = $1)
        ORDER BY name`,
      [req.authUser.id, req.personalProviderManager]
    );
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取供应商列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/providers/lookup-index', requireAuth, async (req, res) => {
  try {
    const index = await fetchProvidersIndex();
    const providers = Object.entries(index).map(([id, entry]) => ({
      id: entry.id,
      name: entry.name || entry.id || id,
      base_url: entry.api || '',
      doc: entry.doc || ''
    })).sort((a, b) => a.name.localeCompare(b.name));
    res.json(providers);
  } catch (error) {
    Logger.error('[获取供应商索引] 错误:', error);
    res.status(500).json({ error: '获取供应商列表失败' });
  }
});

router.get('/providers/lookup/:name', requireAuth, async (req, res) => {
  try {
    const info = await lookupProvider(req.params.name);
    if (!info) {
      return res.status(404).json({ error: '未找到该供应商' });
    }
    res.json(info);
  } catch (error) {
    Logger.error('[查询供应商] 错误:', error);
    res.status(500).json({ error: '查询失败' });
  }
});

router.post('/providers', requireAuth, auditMiddleware(ACTIONS.USER_PROVIDER_CREATE, {
  resourceType: 'provider',
  resourceIdFrom: (req, res) => res._logBody?.id,
  descriptionFrom: (req) => `创建供应商「${req.body?.name || '-'}」`,
}), async (req, res) => {
  const { name, base_url, api_key, models_url, billing_rates_url, notes, billing_kind } = req.body;
  const normalizedBillingKind = ['plan', 'payg'].includes(String(billing_kind || '').trim().toLowerCase())
    ? String(billing_kind).trim().toLowerCase() : '';
  let format = req.body.format;
  if (format != null) {
    format = String(format).trim().toLowerCase();
    let supported = ['openai', 'anthropic', 'responses', 'gemini'].includes(format);
    try { if (!supported) supported = require('../../../utils/provider-extension-registry').isSupportedFormat(format); } catch (_) { /* 忽略 */ }
    if (!supported) return res.status(400).json({ error: 'API 格式无效' });
  }
  if (api_key != null && typeof api_key !== 'string') return res.status(400).json({ error: 'API Key 格式无效' });
  if (notes != null && typeof notes !== 'string') return res.status(400).json({ error: '备注格式无效' });
  if (billing_rates_url != null) {
    if (typeof billing_rates_url !== 'string' || billing_rates_url.length > 1000) return res.status(400).json({ error: '价格目录 URL 最多 1000 个字符' });
    if (billing_rates_url.trim()) {
      let parsed;
      try { parsed = new URL(billing_rates_url.trim()); } catch { return res.status(400).json({ error: '价格目录 URL 格式无效' }); }
      if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search) return res.status(400).json({ error: '价格目录 URL 必须使用公共 HTTP(S) 地址，且不能包含用户信息或查询参数' });
      const checked = await validateProviderUrl(parsed.toString());
      if (!checked.ok) return res.status(400).json({ error: '价格目录 URL 无效: ' + checked.error });
    }
  }

  if (typeof name !== 'string' || !name.trim() || typeof base_url !== 'string' || !base_url.trim()) {
    return res.status(400).json({ error: '请填写供应商名称和 Base URL' });
  }

  try {
    // 生成供应商 ID
    const providerId = `user_${req.authUser.id}_${Date.now()}`;

    // 检查 providers 表有哪些列
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers'"
    );
    const colNames = colCheck.rows.map(r => r.column_name);

    // 动态构建 INSERT 语句
    const encryptedApiKey = encryptSecret(api_key);
    const insertCols = ['id', 'name', 'base_url', 'api_key', 'format', 'enabled'];
    const insertValues = [providerId, name, base_url.replace(/\/+$/, ''), encryptedApiKey, format || 'openai', true];
    if (colNames.includes('api_keys') && encryptedApiKey) {
      insertCols.push('api_keys');
      insertValues.push(JSON.stringify([{ key: encryptedApiKey, weight: 1, enabled: true }]));
    }

    if (colNames.includes('models_url')) {
      insertCols.push('models_url');
      insertValues.push(models_url || '');
    }
    if (colNames.includes('billing_rates_url')) {
      insertCols.push('billing_rates_url');
      insertValues.push(String(billing_rates_url || '').trim());
    }
    if (colNames.includes('notes')) {
      insertCols.push('notes');
      insertValues.push(notes || '');
    }
    if (colNames.includes('billing_kind')) {
      insertCols.push('billing_kind');
      insertValues.push(normalizedBillingKind);
    }
    if (colNames.includes('created_by')) {
      insertCols.push('created_by');
      insertValues.push(req.personalProviderManager ? null : req.authUser.id);
    }
    if (colNames.includes('endpoints') && Object.prototype.hasOwnProperty.call(req.body, 'endpoints')) {
      const normalized = normalizeEndpointsInput(req.body.endpoints, { baseUrl: base_url, format: format || 'openai' });
      if (!normalized.ok) return res.status(400).json({ error: '端点配置无效', errors: normalized.errors });
      insertCols.push('endpoints');
      insertValues.push(JSON.stringify(normalized.endpoints));
    }

    const placeholders = insertValues.map((_, i) => `$${i + 1}`).join(', ');
    await pool.query(
      `INSERT INTO providers (${insertCols.join(', ')}) VALUES (${placeholders})`,
      insertValues
    );

    // 尝试获取模型列表并自动添加
    try {
      const modelsUrl = models_url
        ? (models_url.startsWith('http') ? models_url : `${base_url.replace(/\/+$/, '')}${models_url.startsWith('/') ? '' : '/'}${models_url}`)
        : upstreamUrl(base_url, '/models');
      const urlCheck = await validateProviderUrl(modelsUrl);
      if (!urlCheck.ok) throw new Error(`模型列表 URL 校验失败: ${urlCheck.error}`);
      const modelsRes = await proxyPool.pinnedFetchValidated(urlCheck, {
        headers: { 'Authorization': `Bearer ${api_key}` },
        redirect: 'manual'
      });

      if (modelsRes.ok) {
        const modelsData = await modelsRes.json();
        const models = modelsData.data || modelsData.models || [];

        // 获取用户的个人 Team
        const personalTeam = await getUserPersonalTeam(req.authUser.id);

        // 检查 models 表有哪些列
        const modelColCheck = await pool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name = 'models'"
        );
        const modelColNames = modelColCheck.rows.map(r => r.column_name);

        const addedModels = [];
        for (const model of models.slice(0, 50)) { // 限制最多添加50个模型
          const modelId = `${providerId}_${model.id}`;
          const upstreamModelId = model.id;

          // 检查模型是否已存在
          const existing = await pool.query('SELECT id FROM models WHERE id = $1', [modelId]);
          if (existing.rows.length > 0) continue;

          // 动态构建模型 INSERT 语句
          const modelInsertCols = ['id', 'name', 'provider', 'upstream_model_id', 'enabled'];
          const modelInsertValues = [modelId, model.id, providerId, upstreamModelId, true];

          if (modelColNames.includes('created_by')) {
            modelInsertCols.push('created_by');
            modelInsertValues.push(req.personalProviderManager ? null : req.authUser.id);
          }

          const modelPlaceholders = modelInsertValues.map((_, i) => `$${i + 1}`).join(', ');
          await pool.query(
            `INSERT INTO models (${modelInsertCols.join(', ')}) VALUES (${modelPlaceholders})`,
            modelInsertValues
          );

          // 如果有个人 Team，添加到 Team
          if (personalTeam) {
            await pool.query(
              'INSERT INTO team_models (team_id, model_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
              [personalTeam.id, modelId]
            );
          }
          addedModels.push({ id: modelId, name: model.id, upstream_model_id: upstreamModelId, series: '' });
        }
        if (addedModels.length) {
          await fillMissingModelSeries(pool, addedModels);
          try {
            require('../../../utils/automatic-billing-rates').scheduleNewModelsAutomaticBillingRates(addedModels.map(m => m.id), { db: pool });
          } catch (rateErr) {
            Logger.warn('[用户添加供应商] 新模型自动倍率调度失败: ' + rateErr.message);
          }
        }

        Logger.info(`[用户添加供应商] 用户 ${req.authUser.username} 添加了供应商 ${providerId}，自动导入了 ${Math.min(models.length, 50)} 个模型`);
      }
    } catch (modelErr) {
      Logger.warn(`[用户添加供应商] 获取模型列表失败:`, modelErr.message);
    }

    let billingRatesRefresh = null;
    if (String(billing_rates_url || '').trim()) {
      try {
        billingRatesRefresh = await require('../../../utils/automatic-billing-rates').refreshConfiguredPriceSources(pool, { providerId });
      } catch (refreshError) {
        Logger.warn('[用户添加供应商] 价格目录刷新失败: ' + refreshError.message);
        billingRatesRefresh = { error: refreshError.message };
      }
    }
    res.json({ success: true, provider_id: providerId, ...(billingRatesRefresh ? { billing_rates_refresh: billingRatesRefresh } : {}) });
  } catch (error) {
    Logger.error('[用户添加供应商] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/my-providers', requireAuth, async (req, res) => {
  try {
    // 检查 providers 表是否有 created_by 列
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;
    const billingRatesCol = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'billing_rates_url'"
    );
    const billingRatesSelect = billingRatesCol.rows.length ? 'p.billing_rates_url' : "'' AS billing_rates_url";
    const billingKindCol = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'billing_kind'"
    );
    const billingKindSelect = billingKindCol.rows.length ? 'p.billing_kind' : "'' AS billing_kind";

    let result;
    if (req.personalProviderManager) {
      result = await pool.query(
      `SELECT p.id, p.name, p.base_url, p.format, p.endpoints, p.enabled, p.notes, p.models_url, ${billingRatesSelect}, ${billingKindSelect}, p.test_user_agent, p.forward_headers, p.created_at,
                (SELECT COUNT(*)::int FROM models m WHERE m.provider = p.id) AS model_count
           FROM providers p ORDER BY p.created_at DESC`
      );
    } else if (hasCreatedBy) {
      result = await pool.query(
        `SELECT p.id, p.name, p.base_url, p.format, p.endpoints, p.enabled, p.notes, p.models_url, ${billingRatesSelect}, ${billingKindSelect}, p.test_user_agent, p.forward_headers, p.created_at,
                (SELECT COUNT(*)::int FROM models m WHERE m.provider = p.id) AS model_count
           FROM providers p
          WHERE p.created_by = $1
          ORDER BY p.created_at DESC`,
        [req.authUser.id]
      );
    } else {
      // 如果没有 created_by 列，返回空
      result = { rows: [] };
    }

    // 端点：动态列探测，表尚未迁移时按无附加端点返回
    const endpointCol = (result.rows.length > 0 && !('endpoints' in result.rows[0]))
      ? await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'endpoints'"
      )
      : { rows: [{}] };
    const hasEndpointsColumn = endpointCol.rows.length > 0;
    res.json(result.rows.map(row => ({
      ...row,
      billing_rates_url: row.billing_rates_url || '',
      billing_kind: row.billing_kind || '',
      endpoints: hasEndpointsColumn
        ? normalizeProviderEndpoints(row).filter(e => !e.primary)
          .map(({ url, format, enabled, label }) => ({ url, format, enabled, label }))
        : []
    })));
  } catch (error) {
    Logger.error('[获取用户供应商列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/providers/:id/ping', requireAuth, async (req, res) => {
  try {
    const providerResult = await pool.query('SELECT id, name, base_url, api_key, created_by, enabled FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }
    const provider = providerResult.rows[0];
    provider.api_key = decryptSecret(provider.api_key);

    // 检查权限：自己的供应商 或 全局已启用的供应商
    const isOwner = provider.created_by === req.authUser.id;
    const isGlobalEnabled = !provider.created_by && provider.enabled;
    if (!req.personalProviderManager && !isOwner && !isGlobalEnabled) {
      return res.status(403).json({ error: '无权检测此供应商' });
    }

    const baseUrl = provider.base_url?.replace(/\/+$/, '');
    if (!baseUrl) {
      return res.json({ ok: false, latency_ms: null, error: '未配置 Base URL' });
    }

    const headers = { 'Content-Type': 'application/json' };
    if (provider.api_key) {
      headers['Authorization'] = `Bearer ${provider.api_key}`;
    }

    const candidates = [];
    candidates.push(upstreamUrl(baseUrl, '/models'));
    if (!/\/v\d+(?:[a-z]+\d*)?\/?$/i.test(baseUrl)) {
      candidates.push(`${baseUrl}/models`);
    }

    for (const url of candidates) {
      const start = Date.now();
      try {
        const urlCheck = await validateProviderUrl(url);
        if (!urlCheck.ok) continue;
        const resp = await proxyPool.pinnedFetchValidated(urlCheck, { headers, signal: AbortSignal.timeout(5000), redirect: 'manual' });
        const latency = Date.now() - start;
        if (resp.ok) return res.json({ ok: true, latency_ms: latency, url });
        if (resp.status === 401 || resp.status === 403) {
          return res.json({ ok: true, latency_ms: latency, url, note: `HTTP ${resp.status} (鉴权)` });
        }
      } catch (e) { /* try next */ }
    }

    const start = Date.now();
    try {
      const urlCheck = await validateProviderUrl(baseUrl);
      if (!urlCheck.ok) {
        return res.json({ ok: false, latency_ms: null, error: `Base URL 校验失败: ${urlCheck.error}` });
      }
      const resp = await proxyPool.pinnedFetchValidated(urlCheck, { headers, signal: AbortSignal.timeout(5000), redirect: 'manual' });
      const latency = Date.now() - start;
      return res.json({ ok: true, latency_ms: latency, url: baseUrl, note: `HTTP ${resp.status}` });
    } catch (e) {
      const latency = Date.now() - start;
      return res.json({ ok: false, latency_ms: latency, error: e.message || '连接失败' });
    }
  } catch (error) {
    Logger.error('[用户检测连通性] 错误:', error);
    res.status(500).json({ ok: false, latency_ms: null, error: error.message });
  }
});

router.put('/providers/:id', requireAuth, auditMiddleware(ACTIONS.USER_PROVIDER_UPDATE, {
  resourceType: 'provider',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新供应商 #${req.params.id}`,
}), async (req, res) => {
  const providerId = req.params.id;
  const { name, base_url, api_key, notes, enabled, models_url, billing_rates_url, test_user_agent, forward_headers, billing_kind } = req.body;
  let format = req.body.format;
  if (name != null && (typeof name !== 'string' || !name.trim())) return res.status(400).json({ error: '供应商名称不能为空' });
  if (base_url != null && (typeof base_url !== 'string' || !base_url.trim())) return res.status(400).json({ error: 'Base URL 不能为空' });
  if (format != null) {
    format = String(format).trim().toLowerCase();
    let supported = ['openai', 'anthropic', 'responses', 'gemini'].includes(format);
    try { if (!supported) supported = require('../../../utils/provider-extension-registry').isSupportedFormat(format); } catch (_) { /* 忽略 */ }
    if (!supported) return res.status(400).json({ error: 'API 格式无效' });
  }
  if (enabled != null && typeof enabled !== 'boolean') return res.status(400).json({ error: '启用状态无效' });
  if (notes != null && typeof notes !== 'string') return res.status(400).json({ error: '备注格式无效' });
  if (models_url != null && (typeof models_url !== 'string' || (models_url && !models_url.startsWith('/') && !/^https?:\/\//i.test(models_url)))) return res.status(400).json({ error: '模型列表 URL 格式无效' });
  if (billing_rates_url != null) {
    if (typeof billing_rates_url !== 'string' || billing_rates_url.length > 1000) return res.status(400).json({ error: '价格目录 URL 最多 1000 个字符' });
    if (billing_rates_url.trim()) {
      let parsed;
      try { parsed = new URL(billing_rates_url.trim()); } catch { return res.status(400).json({ error: '价格目录 URL 格式无效' }); }
      if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search) return res.status(400).json({ error: '价格目录 URL 必须使用公共 HTTP(S) 地址，且不能包含用户信息或查询参数' });
      const checked = await validateProviderUrl(parsed.toString());
      if (!checked.ok) return res.status(400).json({ error: '价格目录 URL 无效: ' + checked.error });
    }
  }
  if (test_user_agent != null && (typeof test_user_agent !== 'string' || test_user_agent.length > 500)) return res.status(400).json({ error: '测试 User-Agent 格式无效' });
  if (forward_headers != null && typeof forward_headers !== 'boolean') return res.status(400).json({ error: '请求头转发设置无效' });

  try {
    // 检查是否是用户自己的供应商
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    if (hasCreatedBy || req.personalProviderManager) {
      const check = await pool.query(
        req.personalProviderManager
          ? 'SELECT id FROM providers WHERE id = $1'
          : 'SELECT id FROM providers WHERE id = $1 AND created_by = $2',
        req.personalProviderManager ? [providerId] : [providerId, req.authUser.id]
      );
      if (check.rows.length === 0) {
        return res.status(403).json({ error: '您无权编辑此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }
    const billingRatesColumn = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name='providers' AND column_name='billing_rates_url'"
    );
    const existingProvider = await pool.query(
      `SELECT enabled,${billingRatesColumn.rows.length ? 'billing_rates_url' : "'' AS billing_rates_url"} FROM providers WHERE id=$1`,
      [providerId]
    );
    const previousProvider = existingProvider.rows[0] || {};

    // 更新供应商
    const updates = [];
    const values = [];
    let paramIndex = 1;

    if (name != null) {
      updates.push(`name = $${paramIndex++}`);
      values.push(name.trim());
    }
    if (base_url != null) {
      updates.push(`base_url = $${paramIndex++}`);
      values.push(base_url.trim().replace(/\/+$/, ''));
    }
    if (notes != null) {
      updates.push(`notes = $${paramIndex++}`);
      values.push(notes.trim());
    }
    if (models_url != null) {
      updates.push(`models_url = $${paramIndex++}`);
      values.push(models_url.trim());
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'billing_rates_url')) {
      updates.push(`billing_rates_url = $${paramIndex++}`);
      values.push(String(billing_rates_url || '').trim());
    }
    if (test_user_agent != null) {
      updates.push(`test_user_agent = $${paramIndex++}`);
      values.push(test_user_agent.trim());
    }
    if (forward_headers != null) {
      updates.push(`forward_headers = $${paramIndex++}`);
      values.push(forward_headers);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'billing_kind')) {
      const billingCol = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'billing_kind'");
      if (billingCol.rows.length > 0) {
        const raw = String(billing_kind || '').trim().toLowerCase();
        updates.push(`billing_kind = $${paramIndex++}`);
        values.push(['plan', 'payg'].includes(raw) ? raw : '');
      }
    }
    if (enabled != null) {
      updates.push(`enabled = $${paramIndex++}`);
      values.push(enabled);
    }
    if (api_key) {
      const encryptedApiKey = encryptSecret(api_key);
      updates.push(`api_key = $${paramIndex++}`);
      values.push(encryptedApiKey);
      const apiKeysCol = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'api_keys'");
      if (apiKeysCol.rows.length > 0) {
        updates.push(`api_keys = $${paramIndex++}::jsonb`);
        values.push(JSON.stringify([{ key: encryptedApiKey, weight: 1, enabled: true }]));
      }
    }
    if (format) {
      updates.push(`format = $${paramIndex++}`);
      values.push(format);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'endpoints')) {
      const currentProvider = await pool.query('SELECT base_url, format FROM providers WHERE id = $1', [providerId]);
      const effectiveBaseUrl = base_url ?? currentProvider.rows[0]?.base_url;
      const effectiveFormat = format ?? currentProvider.rows[0]?.format;
      const colCheck = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'endpoints'"
      );
      if (colCheck.rows.length > 0) {
        const normalized = normalizeEndpointsInput(req.body.endpoints, { baseUrl: effectiveBaseUrl, format: effectiveFormat });
        if (!normalized.ok) return res.status(400).json({ error: '端点配置无效', errors: normalized.errors });
        updates.push(`endpoints = $${paramIndex++}::jsonb`);
        values.push(JSON.stringify(normalized.endpoints));
      } else {
        return res.status(400).json({ error: '当前版本不支持附加端点，请升级数据库结构' });
      }
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: '没有要更新的内容' });
    }

    values.push(providerId);
    const updated = await pool.query(
      `UPDATE providers SET ${updates.join(', ')} WHERE id = $${paramIndex} RETURNING billing_rates_url`,
      values
    );
    const finalBillingRatesUrl = String(updated.rows[0]?.billing_rates_url || '').trim();
    const finalEnabled = enabled == null ? previousProvider.enabled !== false : enabled;

    let billingRatesRefresh = null;
    if (enabled === false
        || (Object.prototype.hasOwnProperty.call(req.body, 'billing_rates_url') && !finalBillingRatesUrl)) {
      const billingRates = require('../../../utils/automatic-billing-rates');
      await billingRates.clearProviderPriceSource(pool, providerId);
    } else if (Object.prototype.hasOwnProperty.call(req.body, 'billing_rates_url')
        || (enabled === true && previousProvider.enabled === false)) {
      try {
        const billingRates = require('../../../utils/automatic-billing-rates');
        billingRatesRefresh = await billingRates.refreshConfiguredPriceSources(pool, { providerId });
      } catch (refreshError) {
        Logger.warn('[用户编辑供应商] 价格目录刷新失败: ' + refreshError.message);
        billingRatesRefresh = { error: refreshError.message };
      }
    }

    res.json({ success: true, ...(billingRatesRefresh ? { billing_rates_refresh: billingRatesRefresh } : {}) });
  } catch (error) {
    Logger.error('[用户编辑供应商] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.delete('/providers/:id', requireAuth, auditMiddleware(ACTIONS.USER_PROVIDER_DELETE, {
  resourceType: 'provider',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除供应商 #${req.params.id}`,
}), async (req, res) => {
  const providerId = req.params.id;

  try {
    // 检查是否是用户自己的供应商
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    if (hasCreatedBy || req.personalProviderManager) {
      const check = await pool.query(
        req.personalProviderManager
          ? 'SELECT id FROM providers WHERE id = $1'
          : 'SELECT id FROM providers WHERE id = $1 AND created_by = $2',
        req.personalProviderManager ? [providerId] : [providerId, req.authUser.id]
      );
      if (check.rows.length === 0) {
        return res.status(403).json({ error: '您无权删除此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 删除价格来源状态及报价，再删除供应商关联的模型
    await require('../../../utils/automatic-billing-rates').clearProviderPriceSource(pool, providerId);

    // 删除供应商关联的模型
    await pool.query(
      'DELETE FROM models WHERE provider = $1',
      [providerId]
    );

    // 删除供应商
    await pool.query('DELETE FROM providers WHERE id = $1', [providerId]);

    Logger.info(`[用户删除供应商] 用户 ${req.authUser.username} 删除了供应商 ${providerId}`);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[用户删除供应商] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
