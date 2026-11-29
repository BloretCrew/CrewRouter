'use strict';

// 用户端 子路由：providers

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { fetchProvidersIndex, lookupProvider } = require('../../provider-lookup');
const proxyPool = require('../../proxy-pool');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const { encryptSecret, decryptSecret } = require('../../utils/secret-crypto');
const { validateUrl, upstreamUrl, cleanBaseUrl: normalizeUpstreamBaseUrl } = require('../../utils/url-validator');
const { normalizeProviderEndpoints, normalizeEndpointsInput } = require('../../utils/provider-endpoints');
const { queryProviderQuota, queryProviderQuotaPerKey, saveQuotaSnapshot } = require('../../utils/provider-quota');

const { getUserPersonalTeam } = require('./shared');

// 获取用户可访问的供应商额度（按 Team 关联过滤，仅返回 quota_enabled 的供应商）
// 只读上次刷新（定时自动刷新 / 手动刷新）保存的缓存，不实时调用上游。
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

/**
 * 从单个 Base URL 拉取模型列表（models_url 覆盖 + /models 推断），失败返回 null
 * @returns {Promise<Array<{id:string,name:string}>|null>}
 */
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
      const urlCheck = await validateUrl(modelsUrl, { allowPrivate: false });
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

router.get('/providers/quota', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;

    const providersResult = await pool.query(`
      SELECT DISTINCT p.id, p.name, p.quota_last_ok, p.quota_last_result, p.quota_last_error, p.quota_last_checked_at
      FROM providers p
      JOIN models m ON m.provider = p.id
      JOIN team_models tm ON tm.model_id = m.id
      JOIN user_teams ut ON ut.team_id = tm.team_id
      WHERE ut.user_id = $1 AND p.quota_enabled = TRUE AND p.enabled = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM teams ht
          WHERE ht.id = ut.team_id AND ht.hide_provider_quota = TRUE
        )
      ORDER BY p.name
    `, [userId]);

    const results = [];
    for (const provider of providersResult.rows) results.push(await quotaSnapshotResponse(provider, true));

    res.json({ providers: results });
  } catch (error) {
    Logger.error('[获取供应商额度] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 手动刷新供应商额度：实时调用上游，保存快照并返回最新结果
router.post('/providers/quota/refresh', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;

    const providersResult = await pool.query(`
      SELECT DISTINCT p.*
      FROM providers p
      JOIN models m ON m.provider = p.id
      JOIN team_models tm ON tm.model_id = m.id
      JOIN user_teams ut ON ut.team_id = tm.team_id
      WHERE ut.user_id = $1 AND p.quota_enabled = TRUE AND p.enabled = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM teams ht
          WHERE ht.id = ut.team_id AND ht.hide_provider_quota = TRUE
        )
      ORDER BY p.name
    `, [userId]);

    const results = [];
    for (const provider of providersResult.rows) {
      try {
        const result = await queryProviderQuotaPerKey(provider);
        const history = await saveQuotaSnapshot(provider.id, result);
        const latest = await pool.query(`SELECT id, name, quota_last_ok, quota_last_result, quota_last_checked_at
          FROM providers WHERE id = $1`, [provider.id]);
        results.push(await quotaSnapshotResponse(latest.rows[0] || provider, false, history));
      } catch (error) {
        Logger.warn(`[用户额度刷新] ${provider.id} 失败`);
        const history = await saveQuotaSnapshot(provider.id, { ok: false, error: '额度查询失败' });
        results.push(await quotaSnapshotResponse({ ...provider, quota_last_ok: false }, false, history));
      }
    }

    res.json({ providers: results });
  } catch (error) {
    Logger.error('[刷新供应商额度] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取当前选择的模型
router.get('/current-model', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT current_model_id FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [req.authUser.id]
    );
    const currentModelId = result.rows[0]?.current_model_id || null;

    if (!currentModelId) {
      return res.json({ currentModel: null });
    }

    // 获取模型详情
    const modelResult = await pool.query(
      'SELECT id, name, provider, series, description FROM models WHERE id = $1',
      [currentModelId]
    );
    res.json({ currentModel: modelResult.rows[0] || null });
  } catch (error) {
    Logger.error('[获取当前模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 设置当前选择的模型
router.put('/current-model', requireAuth, auditMiddleware(ACTIONS.API_KEY_UPDATE, {
  resourceType: 'api_key',
  descriptionFrom: (req) => `切换当前模型为 ${req.body?.modelId || '-'}`,
  detailsFrom: (req) => ({ model_id: req.body?.modelId }),
}), async (req, res) => {
  const { modelId } = req.body;
  if (!modelId) {
    return res.status(400).json({ error: '请提供模型 ID' });
  }

  try {
    // 验证模型存在且启用，且供应商已启用
    const modelCheck = await pool.query(
      `SELECT m.id, m.name, p.enabled AS provider_enabled
       FROM models m JOIN providers p ON m.provider = p.id
       WHERE m.id = $1 AND m.enabled = TRUE`,
      [modelId]
    );
    if (modelCheck.rows.length === 0) {
      return res.status(400).json({ error: '模型不存在或未启用' });
    }
    if (modelCheck.rows[0].provider_enabled === false) {
      return res.status(400).json({ error: '该供应商已禁用，无法选择此模型' });
    }

    // user_teams 是 Team 权限唯一来源；users.team_id 仅作兼容投影。
    const tmCheck = await pool.query(
      `SELECT 1 FROM user_teams ut
       JOIN team_models tm ON tm.team_id = ut.team_id
       WHERE ut.user_id = $1 AND tm.model_id = $2 AND tm.enabled = TRUE
       LIMIT 1`,
      [req.authUser.id, modelId]
    );
    if (tmCheck.rows.length === 0) {
      return res.status(403).json({ error: '您所属的 Team 无权使用该模型' });
    }

    // 更新所有该用户的 API Key 的 current_model_id
    await pool.query(
      'UPDATE api_keys SET current_model_id = $1 WHERE user_id = $2',
      [modelId, req.authUser.id]
    );

    res.json({ success: true, model: modelCheck.rows[0] });
  } catch (error) {
    Logger.error('[设置当前模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取可用供应商列表（供用户添加模型时选择）
router.get('/providers', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, format, created_by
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

// 获取 models.dev 供应商索引（用于向导式添加）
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

// 查询单个供应商信息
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

// 用户添加供应商
router.post('/providers', requireAuth, auditMiddleware(ACTIONS.USER_PROVIDER_CREATE, {
  resourceType: 'provider',
  resourceIdFrom: (req, res) => res._logBody?.id,
  descriptionFrom: (req) => `创建供应商「${req.body?.name || '-'}」`,
}), async (req, res) => {
  const { name, base_url, api_key, format, models_url, notes } = req.body;
  if (format != null && !['openai', 'anthropic', 'responses', 'gemini'].includes(format)) return res.status(400).json({ error: 'API 格式无效' });
  if (api_key != null && typeof api_key !== 'string') return res.status(400).json({ error: 'API Key 格式无效' });
  if (notes != null && typeof notes !== 'string') return res.status(400).json({ error: '备注格式无效' });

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
    if (colNames.includes('notes')) {
      insertCols.push('notes');
      insertValues.push(notes || '');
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
      const urlCheck = await validateUrl(modelsUrl, { allowPrivate: false });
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
        }

        Logger.info(`[用户添加供应商] 用户 ${req.authUser.username} 添加了供应商 ${providerId}，自动导入了 ${Math.min(models.length, 50)} 个模型`);
      }
    } catch (modelErr) {
      Logger.warn(`[用户添加供应商] 获取模型列表失败:`, modelErr.message);
    }

    res.json({ success: true, provider_id: providerId });
  } catch (error) {
    Logger.error('[用户添加供应商] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 用户获取自己的供应商列表
router.get('/my-providers', requireAuth, async (req, res) => {
  try {
    // 检查 providers 表是否有 created_by 列
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    let result;
    if (req.personalProviderManager) {
      result = await pool.query(
        `SELECT p.id, p.name, p.base_url, p.format, p.endpoints, p.enabled, p.notes, p.models_url, p.test_user_agent, p.forward_headers, p.created_at,
                (SELECT COUNT(*)::int FROM models m WHERE m.provider = p.id) AS model_count
           FROM providers p ORDER BY p.created_at DESC`
      );
    } else if (hasCreatedBy) {
      result = await pool.query(
        `SELECT p.id, p.name, p.base_url, p.format, p.endpoints, p.enabled, p.notes, p.models_url, p.test_user_agent, p.forward_headers, p.created_at,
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

// 用户检测供应商连通性（自己的供应商 + 有权限访问的全局供应商）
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
        const urlCheck = await validateUrl(url, { allowPrivate: false });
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
      const urlCheck = await validateUrl(baseUrl, { allowPrivate: false });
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

// 用户编辑自己的供应商
router.put('/providers/:id', requireAuth, auditMiddleware(ACTIONS.USER_PROVIDER_UPDATE, {
  resourceType: 'provider',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新供应商 #${req.params.id}`,
}), async (req, res) => {
  const providerId = req.params.id;
  const { name, base_url, api_key, format, notes, enabled, models_url, test_user_agent, forward_headers } = req.body;
  if (name != null && (typeof name !== 'string' || !name.trim())) return res.status(400).json({ error: '供应商名称不能为空' });
  if (base_url != null && (typeof base_url !== 'string' || !base_url.trim())) return res.status(400).json({ error: 'Base URL 不能为空' });
  if (format != null && !['openai', 'anthropic', 'responses', 'gemini'].includes(format)) return res.status(400).json({ error: 'API 格式无效' });
  if (enabled != null && typeof enabled !== 'boolean') return res.status(400).json({ error: '启用状态无效' });
  if (notes != null && typeof notes !== 'string') return res.status(400).json({ error: '备注格式无效' });
  if (models_url != null && (typeof models_url !== 'string' || (models_url && !models_url.startsWith('/') && !/^https?:\/\//i.test(models_url)))) return res.status(400).json({ error: '模型列表 URL 格式无效' });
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
    if (test_user_agent != null) {
      updates.push(`test_user_agent = $${paramIndex++}`);
      values.push(test_user_agent.trim());
    }
    if (forward_headers != null) {
      updates.push(`forward_headers = $${paramIndex++}`);
      values.push(forward_headers);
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
    await pool.query(
      `UPDATE providers SET ${updates.join(', ')} WHERE id = $${paramIndex}`,
      values
    );

    res.json({ success: true });
  } catch (error) {
    Logger.error('[用户编辑供应商] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 用户删除自己的供应商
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

// 用户刷新供应商模型列表
router.post('/providers/:id/refresh-models', requireAuth, async (req, res) => {
  const providerId = req.params.id;

  try {
    // 检查是否是用户自己的供应商
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    let provider;
    if (hasCreatedBy || req.personalProviderManager) {
      const result = await pool.query(
        req.personalProviderManager
          ? 'SELECT * FROM providers WHERE id = $1'
          : 'SELECT * FROM providers WHERE id = $1 AND created_by = $2',
        req.personalProviderManager ? [providerId] : [providerId, req.authUser.id]
      );
      if (result.rows.length === 0) {
        return res.status(403).json({ error: '您无权操作此供应商' });
      }
      provider = result.rows[0];
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 获取模型列表 - 多端点逐个尝试并合并（只新增不删除，合并可覆盖附加端点独有模型）
    const apiKey = decryptSecret(provider.api_key) || '';

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const mergedModels = new Map();
    const successUrls = [];
    for (const endpoint of normalizeProviderEndpoints(provider).filter(e => e.enabled !== false)) {
      const fetched = await fetchModelsFromBase(provider, endpoint.url, headers);
      if (!fetched) continue;
      successUrls.push(endpoint.url);
      for (const model of fetched) {
        if (!mergedModels.has(model.id)) mergedModels.set(model.id, model);
      }
    }

    if (mergedModels.size === 0) {
      Logger.error(`[用户刷新模型] 所有候选地址都失败`);
      return res.status(400).json({ error: '获取模型列表失败，请检查 Base URL 或手动设置模型列表地址' });
    }

    Logger.info(`[用户刷新模型] 成功获取模型列表: ${successUrls.join(', ')}`);

    const models = [...mergedModels.values()];

    // 获取用户的个人 Team
    const personalTeam = await getUserPersonalTeam(req.authUser.id);

    // 检查 models 表有哪些列
    const modelColCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'models'"
    );
    const modelColNames = modelColCheck.rows.map(r => r.column_name);

    let addedCount = 0;
    for (const model of models.slice(0, 100)) { // 限制最多添加100个模型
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
        modelInsertValues.push(req.authUser.id);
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

      addedCount++;
    }

    Logger.info(`[用户刷新模型] 用户 ${req.authUser.username} 刷新了供应商 ${providerId}，新增 ${addedCount} 个模型`);
    res.json({ success: true, added: addedCount, total: models.length });
  } catch (error) {
    Logger.error('[用户刷新模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取用户供应商的模型列表
router.get('/providers/:id/models', requireAuth, async (req, res) => {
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
        return res.status(403).json({ error: '您无权访问此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 获取该供应商下的模型
    const result = await pool.query(
      `SELECT id, name, upstream_model_id, alias, series, description, enabled,
              input_price_per_1k_tokens, output_price_per_1k_tokens,
              cached_output_price_per_1k_tokens, model_multiplier
       FROM models
       WHERE provider = $1
       ORDER BY name`,
      [providerId]
    );

    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取供应商模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除供应商模型
router.delete('/providers/:providerId/models/:modelId', requireAuth, async (req, res) => {
  const { providerId, modelId } = req.params;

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
        return res.status(403).json({ error: '您无权操作此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 删除模型
    await pool.query('DELETE FROM models WHERE id = $1 AND provider = $2', [modelId, providerId]);

    res.json({ success: true });
  } catch (error) {
    Logger.error('[删除供应商模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量删除供应商模型
router.post('/providers/:providerId/models/batch-delete', requireAuth, async (req, res) => {
  const { providerId } = req.params;
  const { modelIds } = req.body;

  if (!modelIds || !Array.isArray(modelIds) || modelIds.length === 0 || modelIds.length > 500 || modelIds.some(id => typeof id !== 'string' || id.length > 200)) {
    return res.status(400).json({ error: '请选择有效模型（最多 500 个）' });
  }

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
        return res.status(403).json({ error: '您无权操作此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 批量删除模型
    const placeholders = modelIds.map((_, i) => `$${i + 2}`).join(', ');
    await pool.query(
      `DELETE FROM models WHERE provider = $1 AND id IN (${placeholders})`,
      [providerId, ...modelIds]
    );

    res.json({ success: true, deleted: modelIds.length });
  } catch (error) {
    Logger.error('[批量删除供应商模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 批量更新供应商模型
router.post('/providers/:providerId/models/batch-update', requireAuth, async (req, res) => {
  const { providerId } = req.params;
  const { modelIds, updates } = req.body;

  if (!modelIds || !Array.isArray(modelIds) || modelIds.length === 0 || modelIds.length > 500 || modelIds.some(id => typeof id !== 'string' || id.length > 200)) {
    return res.status(400).json({ error: '请选择有效模型（最多 500 个）' });
  }

  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return res.status(400).json({ error: '请提供更新内容' });
  }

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
        return res.status(403).json({ error: '您无权操作此供应商' });
      }
    } else {
      return res.status(403).json({ error: '不支持此操作' });
    }

    // 构建更新语句
    const allowedFields = ['enabled', 'input_price_per_1k_tokens', 'output_price_per_1k_tokens', 'cached_output_price_per_1k_tokens', 'series', 'description', 'alias'];
    const updateClauses = [];
    const values = [providerId];
    let paramIndex = 2;

    const unknownFields = Object.keys(updates).filter(key => !allowedFields.includes(key));
    if (unknownFields.length) return res.status(400).json({ error: '包含不支持的更新字段' });
    for (const [key, value] of Object.entries(updates)) {
      if (key.endsWith('_price_per_1k_tokens') && (!Number.isFinite(Number(value)) || Number(value) < 0)) {
        return res.status(400).json({ error: '模型价格必须为非负数字' });
      }
      if (key === 'enabled' && typeof value !== 'boolean') return res.status(400).json({ error: '启用状态无效' });
      if (['series', 'description', 'alias'].includes(key) && typeof value !== 'string') return res.status(400).json({ error: '模型文本字段格式无效' });
      updateClauses.push(`${key} = $${paramIndex}`);
      values.push(value);
      paramIndex++;
    }

    if (updateClauses.length === 0) {
      return res.status(400).json({ error: '没有有效的更新内容' });
    }

    // 批量更新
    const placeholders = modelIds.map((_, i) => `$${paramIndex + i}`).join(', ');
    const query = `
      UPDATE models
      SET ${updateClauses.join(', ')}
      WHERE provider = $1 AND id IN (${placeholders})
    `;

    const result = await pool.query(query, [...values, ...modelIds]);

    Logger.info(`[批量更新模型] 用户 ${req.authUser.username} 更新了 ${result.rowCount} 个模型`);
    res.json({ success: true, updated: result.rowCount });
  } catch (error) {
    Logger.error('[批量更新模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
