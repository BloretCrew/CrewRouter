'use strict';

// 用户端 子路由：keys-models

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  HARNESS_SOURCES,
  isHarnessSource,
  sourceLabel,
} = require('../../utils/request-source');
const { normalizeRequestModelBindings } = require('../../utils/request-model-bindings');
const { configuredRouteParameterOptions, parseRouteParameters } = require('../../utils/route-parameters');
const { attachBenchmarkRankings, normalizeExternalRankings } = require('../../utils/benchmark-rankings');
const { attachModelSeriesIcons } = require('../../utils/model-series');

const { getApiKeyAccess, withApiKeyWrite } = require('./shared');

const MAX_MODEL_QUEUE_SIZE = 10;

/** API Key 模型库可选项中的路由组：user 拥有/可见的启用组，带成员摘要。 */
async function listUserRoutingGroupsForKey(db, ownerUserId, apiKeyId) {
  try {
    const r = await db.query(
      'SELECT id, name, enabled, routing, members, template FROM routing_groups WHERE (user_id IS NULL OR user_id = $1) AND enabled = TRUE ORDER BY name',
      [ownerUserId]
    );
    return r.rows.map(row => {
      const members = Array.isArray(row.members) ? row.members : [];
      return {
        id: require('../../utils/routing-groups').groupRefName(row.id),
        model_id: require('../../utils/routing-groups').groupRefName(row.id),
        name: row.name || row.id,
        provider: 'routing_group',
        provider_name: '路由组',
        series: 'routing-group',
        icon_url: '',
        upstream_model_id: row.id,
        description: `路由组 · ${members.length} 个成员`,
        is_routing_group: true,
        routing_group: { id: row.id, routing: row.routing, member_count: members.length, template: row.template || '' },
        assigned: false,
        sort_order: null,
      };
    });
  } catch (_) {
    return [];
  }
}

/** 路由组引用 group/<id> 是否可被发起者使用；是则返回组行。 */
async function findUserGroupId(groupRef, ownerUserId, db = pool) {
  const gid = require('../../utils/routing-groups').groupIdFromRef(groupRef);
  if (!gid) return null;
  try {
    const r = await db.query(
      'SELECT id, name, enabled, user_id, members FROM routing_groups WHERE id = $1',
      [gid]
    );
    const row = r.rows[0];
    if (!row) return null;
    if (row.user_id != null && Number(row.user_id) !== Number(ownerUserId)) return null;
    return row;
  } catch (_) {
    return null;
  }
}

/** 校验模型（或路由组引用）是否可被 Key 发起者使用（与默认模型队列一致） */
async function assertOwnerCanUseModel(modelId, ownerUserId, db = pool) {
  const groupRef = require('../../utils/routing-groups').groupIdFromRef(modelId);
  if (groupRef) {
    const group = await findUserGroupId(modelId, ownerUserId, db);
    if (!group) return { error: `路由组不存在: ${modelId}`, status: 404 };
    if (group.enabled === false) return { error: `路由组已停用: ${modelId}`, status: 400 };
    return {
      row: {
        id: modelId,
        name: group.name || groupRef,
        provider_name: '路由组',
        upstream_model_id: modelId,
        is_routing_group: true,
      },
    };
  }
  const modelCheck = await db.query(
    `SELECT m.id, m.name, m.enabled AS model_enabled, p.enabled AS provider_enabled, p.name AS provider_name, m.upstream_model_id, m.series, m.alias, m.icon_url, m.benchmark_rankings, p.base_url, p.format, p.endpoints,
            EXISTS (
              SELECT 1 FROM team_models tm
              JOIN user_teams ut ON ut.team_id = tm.team_id
              WHERE tm.model_id = m.id AND tm.enabled = TRUE AND ut.user_id = $2
            ) AS owner_can_use
     FROM models m JOIN providers p ON m.provider = p.id
     WHERE m.id = $1`,
    [modelId, ownerUserId]
  );
  if (modelCheck.rows.length === 0) {
    return { error: `模型不存在: ${modelId}`, status: 404 };
  }
  if (modelCheck.rows[0].model_enabled === false) {
    return { error: `模型已禁用，无法选择: ${modelId}`, status: 400 };
  }
  if (modelCheck.rows[0].provider_enabled === false) {
    return { error: `该供应商已禁用，无法选择模型: ${modelId}`, status: 400 };
  }
  if (!modelCheck.rows[0].owner_can_use) {
    return { error: `发起者无权使用该模型: ${modelId}`, status: 403 };
  }
  return { row: modelCheck.rows[0] };
}

// 获取 API Key 可用的模型列表（基于用户所在 Team）+ 有序队列
router.get('/api-keys/:id/models', requireAuth, async (req, res) => {
  try {
    const keyAccess = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!keyAccess) return res.status(404).json({ error: '密钥不存在' });

    const apiKeyId = parseInt(req.params.id, 10);

    // 有序队列
    const queueResult = await pool.query(
      `SELECT akm.model_id, akm.sort_order, m.name, m.provider, p.name AS provider_name, p.base_url AS provider_base_url, m.series, m.icon_url,
              m.upstream_model_id, m.alias, m.benchmark_rankings
       FROM api_key_models akm
       LEFT JOIN models m ON m.id = akm.model_id
       LEFT JOIN providers p ON p.id = m.provider
       WHERE akm.api_key_id = $1 AND akm.enabled IS DISTINCT FROM FALSE
       ORDER BY akm.sort_order ASC, akm.id ASC`,
      [apiKeyId]
    );
    const queueGroupRows = await listUserRoutingGroupsForKey(pool, keyAccess.owner_user_id, apiKeyId);
    const queueGroupById = new Map(queueGroupRows.map(g => [String(g.id), g]));
    const queue = queueResult.rows.map((row, idx) => {
      const groupOption = queueGroupById.get(String(row.model_id));
      if (groupOption) {
        return {
          model_id: row.model_id,
          id: row.model_id,
          name: groupOption.name,
          provider: 'routing_group',
          provider_name: '路由组',
          provider_base_url: '',
          series: 'routing-group',
          icon_url: '',
          upstream_model_id: groupOption.routing_group?.id || row.model_id,
          alias: '',
          benchmark_rankings: null,
          is_routing_group: true,
          routing_group: groupOption.routing_group,
          sort_order: row.sort_order != null ? row.sort_order : idx
        };
      }
      return {
        model_id: row.model_id,
        id: row.model_id,
        name: row.name || row.model_id,
        provider: row.provider,
        provider_name: row.provider_name || '',
        provider_base_url: row.provider_base_url || '',
        series: row.series,
        icon_url: row.icon_url,
        upstream_model_id: row.upstream_model_id,
        alias: row.alias,
        benchmark_rankings: row.benchmark_rankings,
        sort_order: row.sort_order != null ? row.sort_order : idx
      };
    });
    await attachBenchmarkRankings(pool, queue);
    await attachModelSeriesIcons(pool, queue);
    queue.forEach(row => { row.benchmark_rankings = normalizeExternalRankings(row.benchmark_rankings); });

    // Co-Key 始终按发起者所在 Team 决定可用模型，避免成员改变计费归属权限。
    const userTeamsResult = await pool.query(
      'SELECT team_id FROM user_teams WHERE user_id = $1',
      [keyAccess.owner_user_id]
    );
    const teamIds = userTeamsResult.rows.map(r => r.team_id);

    if (teamIds.length === 0) {
      return res.json({ models: [], queue });
    }

    // 获取所有 Team 可用的模型（去重），并标记当前 Key 队列中的模型
    const placeholders = teamIds.map((_, i) => `$${i + 2}`).join(', ');
    const result = await pool.query(`
      SELECT DISTINCT m.id, m.name, m.provider, p.name AS provider_name, p.base_url AS provider_base_url, m.series, m.description, m.enabled, m.icon_url,
             m.upstream_model_id, m.alias, m.benchmark_rankings,
             m.input_price_per_1k_tokens, m.output_price_per_1k_tokens,
             COALESCE(akm.model_id IS NOT NULL, FALSE) AS assigned,
             akm.sort_order
      FROM team_models tm
      JOIN models m ON tm.model_id = m.id
      LEFT JOIN providers p ON p.id = m.provider
      LEFT JOIN api_key_models akm ON akm.model_id = m.id AND akm.api_key_id = $1
      WHERE tm.team_id IN (${placeholders}) AND tm.enabled = TRUE AND m.enabled = TRUE
      ORDER BY m.provider, m.name
    `, [apiKeyId, ...teamIds]);

    await attachBenchmarkRankings(pool, result.rows);
    await attachModelSeriesIcons(pool, result.rows);
    const groupRows = await listUserRoutingGroupsForKey(pool, keyAccess.owner_user_id, apiKeyId);
    res.json({
      models: result.rows.map(row => ({
        ...row,
        benchmark_rankings: normalizeExternalRankings(row.benchmark_rankings)
      })).concat(groupRows),
      queue
    });
  } catch (error) {
    Logger.error('[获取密钥模型列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新 API Key 模型队列（有序；兼容旧单选 modelId）
router.put('/api-keys/:id/models', requireAuth, auditMiddleware(ACTIONS.API_KEY_MODELS, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req, res) => `更新 API Key #${req.params.id} 模型队列`,
  detailsFrom: (req, res) => ({ model_ids: req.body?.modelIds || (req.body?.modelId ? [req.body.modelId] : []) }),
}), async (req, res) => {
  const { modelId, modelIds } = req.body;
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit, lockedKeyAccess) => {
      const keyAccess = lockedKeyAccess;

      // 归一化为有序 modelIds
      let orderedIds = [];
      if (Array.isArray(modelIds)) {
        orderedIds = modelIds.map(id => String(id || '').trim()).filter(Boolean);
      } else if (modelId) {
        orderedIds = [String(modelId).trim()].filter(Boolean);
      }

      // 去重，保留首次出现顺序
      const seen = new Set();
      orderedIds = orderedIds.filter(id => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });

      if (orderedIds.length > MAX_MODEL_QUEUE_SIZE) {
        return res.status(400).json({ error: `模型队列最多 ${MAX_MODEL_QUEUE_SIZE} 个` });
      }

      // 校验每个模型存在、供应商启用，且属于发起者可用的 Team。
      for (const mid of orderedIds) {
        const groupRefId = require('../../utils/routing-groups').groupIdFromRef(mid);
        if (groupRefId) {
          const group = await findUserGroupId(mid, keyAccess.owner_user_id, db);
          if (!group) return res.status(404).json({ error: `路由组不存在: ${mid}` });
          if (group.enabled === false) return res.status(400).json({ error: `路由组已停用: ${mid}` });
          continue;
        }
        const modelCheck = await db.query(
          `SELECT m.id, p.enabled AS provider_enabled,
                  EXISTS (
                    SELECT 1 FROM team_models tm
                    JOIN user_teams ut ON ut.team_id = tm.team_id
                    WHERE tm.model_id = m.id AND tm.enabled = TRUE AND ut.user_id = $2
                  ) AS owner_can_use
           FROM models m JOIN providers p ON m.provider = p.id
           WHERE m.id = $1`,
          [mid, keyAccess.owner_user_id]
        );
        if (modelCheck.rows.length === 0) {
          return res.status(404).json({ error: `模型不存在: ${mid}` });
        }
        if (modelCheck.rows[0].provider_enabled === false) {
          return res.status(400).json({ error: `该供应商已禁用，无法选择模型: ${mid}` });
        }
        if (!modelCheck.rows[0].owner_can_use) {
          return res.status(403).json({ error: `发起者无权使用该模型: ${mid}` });
        }
      }

      const apiKeyId = parseInt(req.params.id, 10);
      await db.query('DELETE FROM api_key_models WHERE api_key_id = $1', [apiKeyId]);
      for (let i = 0; i < orderedIds.length; i++) {
        await db.query(
          'INSERT INTO api_key_models (api_key_id, model_id, sort_order) VALUES ($1, $2, $3)',
          [apiKeyId, orderedIds[i], i]
        );
      }
      await db.query(
        'UPDATE api_keys SET current_model_id = $1 WHERE id = $2',
        [orderedIds[0] || null, apiKeyId]
      );

      // 立即失效 API Key 缓存，使新队列即时生效
      invalidateAfterCommit(apiKeyId, { action: 'updated', payload: { fields: ['model_queue'] } });

      res.json({ success: true, modelIds: orderedIds, current_model_id: orderedIds[0] || null });
    });
  } catch (error) {
    Logger.error('[更新密钥模型] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取 API Key 的 Harness 单独绑定
router.get('/api-keys/:id/harness-models', requireAuth, async (req, res) => {
  try {
    const keyAccess = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!keyAccess) return res.status(404).json({ error: '密钥不存在' });

    const result = await pool.query(
      `SELECT akhm.harness, akhm.model_id, m.name, m.series, m.icon_url, m.upstream_model_id, m.alias, m.benchmark_rankings, p.name AS provider_name, p.base_url AS provider_base_url
       FROM api_key_harness_models akhm
       LEFT JOIN models m ON m.id = akhm.model_id
       LEFT JOIN providers p ON m.provider = p.id
       WHERE akhm.api_key_id = $1
       ORDER BY akhm.harness ASC`,
      [req.params.id]
    );

    const harnessModels = result.rows.map(r => ({
      harness: r.harness,
      model_id: r.model_id,
      name: r.name || r.model_id,
      series: r.series,
      icon_url: r.icon_url,
      upstream_model_id: r.upstream_model_id,
      alias: r.alias,
      benchmark_rankings: r.benchmark_rankings,
      provider_name: r.provider_name || '',
      provider_base_url: r.provider_base_url || '',
      label: sourceLabel(r.harness),
    }));
    await attachBenchmarkRankings(pool, harnessModels);
    await attachModelSeriesIcons(pool, harnessModels);
    res.json({
      harness_models: harnessModels,
      available_harnesses: HARNESS_SOURCES.map(h => ({ id: h, label: sourceLabel(h) })),
    });
  } catch (error) {
    Logger.error('[获取密钥 Harness 绑定] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 设置 / 清除 API Key 对某个 Harness 的模型绑定
router.put('/api-keys/:id/harness-models', requireAuth, auditMiddleware(ACTIONS.API_KEY_MODELS, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => {
    const h = req.body?.harness || '';
    const mid = req.body?.modelId;
    if (mid == null || mid === '') {
      return `清除 API Key #${req.params.id} 的 ${h || 'harness'} 模型绑定`;
    }
    return `为 API Key #${req.params.id} 绑定 ${h} → ${mid}`;
  },
  detailsFrom: (req) => ({ harness: req.body?.harness, model_id: req.body?.modelId ?? null }),
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit, lockedKeyAccess) => {
      const keyAccess = lockedKeyAccess;

      const harness = String(req.body?.harness || '').trim().toLowerCase();
      if (!isHarnessSource(harness) || harness === 'unknown') {
        return res.status(400).json({
          error: `无效的 harness，可选: ${HARNESS_SOURCES.join(', ')}`,
        });
      }

      const apiKeyId = parseInt(req.params.id, 10);
      const rawModelId = req.body?.modelId;
      const clear = rawModelId == null || rawModelId === '';

      if (clear) {
        await db.query(
          'DELETE FROM api_key_harness_models WHERE api_key_id = $1 AND harness = $2',
          [apiKeyId, harness]
        );
        invalidateAfterCommit(apiKeyId, { action: 'updated', payload: { fields: ['harness_model'] } });
        return res.json({
          success: true,
          harness,
          model_id: null,
          cleared: true,
        });
      }

      const modelId = String(rawModelId).trim();
      const check = await assertOwnerCanUseModel(modelId, keyAccess.owner_user_id, db);
      if (check.error) {
        return res.status(check.status).json({ error: check.error });
      }

      await db.query(
        `INSERT INTO api_key_harness_models (api_key_id, harness, model_id, updated_at)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
         ON CONFLICT (api_key_id, harness)
         DO UPDATE SET model_id = EXCLUDED.model_id, updated_at = CURRENT_TIMESTAMP`,
        [apiKeyId, harness, modelId]
      );

      invalidateAfterCommit(apiKeyId, { action: 'updated', payload: { fields: ['harness_model'] } });
      const model = { ...check.row };
      await attachBenchmarkRankings(db, [model], { inTransaction: true });
      await attachModelSeriesIcons(db, [model], { inTransaction: true });
      res.json({
        success: true,
        harness,
        model_id: modelId,
        name: model.name || modelId,
        series: model.series,
        icon_url: model.icon_url,
        upstream_model_id: model.upstream_model_id,
        alias: model.alias,
        series_icon_url: model.series_icon_url || '',
        benchmark_rankings: model.benchmark_rankings || [],
        provider_name: model.provider_name || '',
        provider_base_url: model.base_url || '',
        label: sourceLabel(harness),
        cleared: false,
      });
    });
  } catch (error) {
    Logger.error('[更新密钥 Harness 绑定] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取 API Key 的请求模型名映射与可用目标模型
router.get('/api-keys/:id/request-model-bindings', requireAuth, async (req, res) => {
  try {
    const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!access) return res.status(404).json({ error: '密钥不存在' });
    const [bindingRows, modelRows] = await Promise.all([
      pool.query(`SELECT b.request_model_name, b.harness, b.model_id, m.name, m.series, m.icon_url, m.upstream_model_id, m.alias, m.benchmark_rankings, p.name AS provider_name, p.base_url AS provider_base_url,
                 b.created_at, b.last_used_at
        FROM api_key_request_model_bindings b
        LEFT JOIN models m ON m.id = b.model_id
        LEFT JOIN providers p ON p.id = m.provider
        WHERE b.api_key_id = $1 ORDER BY b.request_model_name, b.harness NULLS FIRST`, [req.params.id]),
      pool.query(`SELECT DISTINCT m.id, m.name, m.alias, m.upstream_model_id, m.series, m.icon_url, m.benchmark_rankings, p.name AS provider_name, p.base_url AS provider_base_url
        FROM models m
        JOIN providers p ON p.id = m.provider AND p.enabled = TRUE
        JOIN team_models tm ON tm.model_id = m.id AND tm.enabled = TRUE
        JOIN user_teams ut ON ut.team_id = tm.team_id AND ut.user_id = $1
        WHERE m.enabled = TRUE
          AND m.id <> 'fusion'
          AND LOWER(COALESCE(m.alias, '')) NOT LIKE 'fusion:%'
          AND LOWER(COALESCE(m.alias, '')) NOT LIKE 'fusion/%'
        ORDER BY m.name`, [access.owner_user_id]),
    ]);
    const models = modelRows.rows;
    const bindingGroupOptions = await listUserRoutingGroupsForKey(pool, access.owner_user_id, req.params.id);
    const bindingGroupById = new Map(bindingGroupOptions.map(g => [String(g.id), g]));
    const bindings = bindingRows.rows.map(row => {
      const groupOption = bindingGroupById.get(String(row.model_id));
      if (groupOption) {
        return {
          request_model_name: row.request_model_name,
          requestModelName: row.request_model_name,
          harness: row.harness,
          model_id: row.model_id,
          modelId: row.model_id,
          name: groupOption.name,
          series: 'routing-group',
          icon_url: '',
          upstream_model_id: groupOption.routing_group?.id || row.model_id,
          alias: '',
          benchmark_rankings: null,
          provider_name: '路由组',
          provider_base_url: '',
          providerName: '路由组',
          is_routing_group: true,
          routing_group: groupOption.routing_group,
          created_at: row.created_at,
          createdAt: row.created_at,
          last_used_at: row.last_used_at,
          lastUsedAt: row.last_used_at,
        };
      }
      return {
        request_model_name: row.request_model_name,
        requestModelName: row.request_model_name,
        harness: row.harness,
        model_id: row.model_id,
        modelId: row.model_id,
        name: row.name || row.model_id,
        series: row.series,
        icon_url: row.icon_url,
        upstream_model_id: row.upstream_model_id,
        alias: row.alias,
        benchmark_rankings: row.benchmark_rankings,
        provider_name: row.provider_name || '',
        provider_base_url: row.provider_base_url || '',
        providerName: row.provider_name || '',
        created_at: row.created_at,
        createdAt: row.created_at,
        last_used_at: row.last_used_at,
        lastUsedAt: row.last_used_at,
      };
    });
    const decorated = [...bindings, ...models];
    await attachBenchmarkRankings(pool, decorated);
    await attachModelSeriesIcons(pool, decorated);
    for (const binding of bindings) {
      binding.series_icon_url = binding.series_icon_url || '';
      binding.benchmark_rankings = binding.benchmark_rankings || [];
    }
    res.json({
      bindings,
      models: bindingGroupOptions.concat(models),
      routing_group_targets: bindingGroupOptions.map(g => ({ id: g.id, name: g.name, routing: g.routing_group?.routing || 'order', member_count: g.routing_group?.member_count || 0 })),
      available_harnesses: HARNESS_SOURCES.map(harness => ({ id: harness, label: sourceLabel(harness) })),
    });
  } catch (error) {
    Logger.error('[获取请求模型名映射] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 原子替换 API Key 的请求模型名映射列表
router.put('/api-keys/:id/request-model-bindings', requireAuth, auditMiddleware(ACTIONS.API_KEY_MODELS, {
  resourceType: 'api_key',
  resourceIdFrom: req => req.params.id,
  descriptionFrom: req => `更新 API Key #${req.params.id} 请求模型名映射`,
  detailsFrom: req => ({ binding_count: Array.isArray(req.body?.bindings) ? req.body.bindings.length : 0 }),
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, {}, async (db, reply, invalidateAfterCommit, access) => {
      const parsed = normalizeRequestModelBindings(req.body?.bindings, { isHarnessSource, harnessSources: HARNESS_SOURCES });
      if (parsed.error) return reply.status(400).json({ error: parsed.error });
      const normalized = parsed.bindings;
      // 先整体校验授权再落库：任一目标模型不可用都返回 4xx，且不产生部分写入。
      const targets = new Map();
      const targetModels = [];
      for (const binding of normalized) {
        const check = await assertOwnerCanUseModel(binding.modelId, access.owner_user_id, db);
        if (check.error) return reply.status(check.status).json({ error: check.error });
        const target = {
          name: check.row.name || binding.modelId,
          providerName: check.row.provider_name || '',
          series: check.row.series,
          icon_url: check.row.icon_url,
          provider_base_url: check.row.base_url || '',
          upstream_model_id: check.row.upstream_model_id,
          alias: check.row.alias,
          benchmark_rankings: check.row.benchmark_rankings,
        };
        targets.set(binding.modelId, target);
        targetModels.push(target);
      }
      await attachBenchmarkRankings(db, targetModels, { inTransaction: true });
      await attachModelSeriesIcons(db, targetModels, { inTransaction: true });
      const apiKeyId = Number(req.params.id);
      const existingResult = await db.query(
        `SELECT request_model_name, harness, created_at, last_used_at
           FROM api_key_request_model_bindings WHERE api_key_id = $1`,
        [apiKeyId]
      );
      const existingByKey = new Map(existingResult.rows.map(row => [
        `${row.harness || ''}:${String(row.request_model_name || '').toLowerCase()}`,
        row,
      ]));
      await db.query('DELETE FROM api_key_request_model_bindings WHERE api_key_id = $1', [apiKeyId]);
      const savedBindings = [];
      for (const binding of normalized) {
        const previous = existingByKey.get(`${binding.harness || ''}:${binding.requestModelName}`);
        const result = await db.query(`INSERT INTO api_key_request_model_bindings (api_key_id, request_model_name, harness, model_id, created_at, updated_at, last_used_at)
          VALUES ($1, $2, $3, $4, COALESCE($5, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP, $6)
          RETURNING request_model_name, harness, model_id, created_at, last_used_at`, [apiKeyId, binding.requestModelName, binding.harness, binding.modelId, previous?.created_at || null, previous?.last_used_at || null]);
        const row = result.rows[0];
        const target = targets.get(row.model_id);
        savedBindings.push({
          requestModelName: row.request_model_name,
          request_model_name: row.request_model_name,
          harness: row.harness,
          modelId: row.model_id,
          model_id: row.model_id,
          name: target?.name || row.model_id,
          series: target?.series,
          icon_url: target?.icon_url,
          upstream_model_id: target?.upstream_model_id,
          alias: target?.alias,
          series_icon_url: target?.series_icon_url || '',
          benchmark_rankings: target?.benchmark_rankings || [],
          provider_name: target?.providerName || '',
          provider_base_url: target?.provider_base_url || '',
          providerName: target?.providerName || '',
          createdAt: row.created_at,
          created_at: row.created_at,
          lastUsedAt: row.last_used_at,
          last_used_at: row.last_used_at,
        });
      }
      invalidateAfterCommit(apiKeyId, { action: 'updated', payload: { fields: ['request_model_bindings'] } });
      return reply.json({ success: true, bindings: savedBindings });
    });
  } catch (error) {
    Logger.error('[更新请求模型名映射] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取 API Key 的 Fusion 配置
router.get('/api-keys/:id/fusion-config', requireAuth, async (req, res) => {
  try {
    const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!access) return res.status(404).json({ error: '密钥不存在' });
    const keyResult = await pool.query(
      'SELECT fusion_panel_models, fusion_judge_model_id, fusion_outer_model_id, fusion_enabled, fusion_synthesis_prompt_enabled FROM api_keys WHERE id = $1',
      [req.params.id]
    );
    if (keyResult.rows.length === 0) {
      return res.status(404).json({ error: '密钥不存在' });
    }

    const key = keyResult.rows[0];
    res.json({
      panel_models: key.fusion_panel_models || [],
      judge_model_id: key.fusion_judge_model_id || '',
      outer_model_id: key.fusion_outer_model_id || '',
      fusion_enabled: key.fusion_enabled !== false,
      fusion_synthesis_prompt_enabled: key.fusion_synthesis_prompt_enabled !== false
    });
  } catch (error) {
    Logger.error('[获取Fusion配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新 API Key 的 Fusion 配置
router.put('/api-keys/:id/fusion-config', requireAuth, auditMiddleware(ACTIONS.API_KEY_FUSION, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新 API Key #${req.params.id} Fusion 配置`,
  detailsFrom: (req) => ({
    panel_models: req.body?.panel_models,
    judge_model_id: req.body?.judge_model_id,
    outer_model_id: req.body?.outer_model_id,
    fusion_enabled: req.body?.fusion_enabled,
    fusion_synthesis_prompt_enabled: req.body?.fusion_synthesis_prompt_enabled,
  }),
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit, lockedKeyAccess) => {
      const { panel_models, judge_model_id, outer_model_id, fusion_enabled, fusion_synthesis_prompt_enabled } = req.body;

      const access = lockedKeyAccess;

      if (!Array.isArray(panel_models)) {
        return res.status(400).json({ error: 'panel_models 必须为数组' });
      }
      const normalizedPanelModels = [...new Set(panel_models.map(id => String(id || '').trim()).filter(Boolean))];
      if (normalizedPanelModels.length > 10) {
        return res.status(400).json({ error: 'Fusion Panel 模型最多 10 个' });
      }
      const normalizedJudgeModel = String(judge_model_id || '').trim();
      const normalizedOuterModel = String(outer_model_id || '').trim();
      const fusionModelIds = [...new Set([...normalizedPanelModels, normalizedJudgeModel, normalizedOuterModel].filter(Boolean))];
      if (fusionModelIds.length > 0) {
        const allowedModels = await db.query(
          `SELECT DISTINCT m.id
           FROM models m
           JOIN providers p ON p.id = m.provider AND p.enabled = TRUE
           JOIN team_models tm ON tm.model_id = m.id AND tm.enabled = TRUE
           JOIN user_teams ut ON ut.team_id = tm.team_id
           WHERE m.id = ANY($1::text[]) AND m.enabled = TRUE AND ut.user_id = $2`,
          [fusionModelIds, access.owner_user_id]
        );
        const allowedIds = new Set(allowedModels.rows.map(row => String(row.id)));
        const forbiddenId = fusionModelIds.find(id => !allowedIds.has(id));
        if (forbiddenId) {
          return res.status(403).json({ error: `发起者无权使用该 Fusion 模型: ${forbiddenId}` });
        }
      }

      await db.query(
        `UPDATE api_keys
         SET fusion_panel_models = $1, fusion_judge_model_id = $2, fusion_outer_model_id = $3,
             fusion_enabled = $4, fusion_synthesis_prompt_enabled = $5
         WHERE id = $6`,
        [
          JSON.stringify(normalizedPanelModels),
          normalizedJudgeModel,
          normalizedOuterModel,
          fusion_enabled !== false,
          fusion_synthesis_prompt_enabled !== false,
          req.params.id
        ]
      );

      invalidateAfterCommit(parseInt(req.params.id), { action: 'updated', payload: { fields: ['fusion_config'] } });
      Logger.info(`[Fusion] 更新 API Key ${req.params.id} 的 Fusion 配置: enabled=${fusion_enabled !== false}, synthesisPrompt=${fusion_synthesis_prompt_enabled !== false}, panel=${normalizedPanelModels.length}, judge=${normalizedJudgeModel}, outer=${normalizedOuterModel}`);
      res.json({ success: true });
    });
  } catch (error) {
    Logger.error('[更新Fusion配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取 API Key 的额度预警配置
router.get('/api-keys/:id/quota-warning', requireAuth, async (req, res) => {
  try {
    const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!access) return res.status(404).json({ error: '密钥不存在' });
    const result = await pool.query('SELECT quota_warning_enabled FROM api_keys WHERE id = $1', [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: '密钥不存在' });
    res.json({ quota_warning_enabled: result.rows[0].quota_warning_enabled === true });
  } catch (error) {
    Logger.error('[获取额度预警配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/api-keys/:id/quota-warning', requireAuth, auditMiddleware(ACTIONS.API_KEY_UPDATE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `${req.body?.quota_warning_enabled ? '启用' : '关闭'} API Key #${req.params.id} 额度预警`
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit) => {
      const result = await db.query(
        'UPDATE api_keys SET quota_warning_enabled = $1 WHERE id = $2 RETURNING id, quota_warning_enabled',
        [req.body?.quota_warning_enabled === true, req.params.id]
      );
      invalidateAfterCommit(parseInt(req.params.id, 10), { action: 'updated', payload: { fields: ['quota_warning'] } });
      res.json({ success: true, quota_warning_enabled: result.rows[0].quota_warning_enabled });
    });
  } catch (error) {
    Logger.error('[更新额度预警配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

const routeParametersPath = '/api-keys/:id/route-parameters';

router.get(routeParametersPath, requireAuth, async (req, res) => {
  try {
    const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!access) return res.status(404).json({ error: '密钥不存在' });
    const { rows } = await pool.query(`
      WITH bound_models AS (
        SELECT current_model_id AS model_id, -1 AS sort_order FROM api_keys WHERE id = $1
        UNION ALL
        SELECT model_id, sort_order FROM api_key_models WHERE api_key_id = $1 AND enabled IS DISTINCT FROM FALSE
        UNION ALL
        SELECT model_id, NULL AS sort_order FROM api_key_harness_models WHERE api_key_id = $1
        UNION ALL
        SELECT model_id, NULL AS sort_order FROM api_key_request_model_bindings WHERE api_key_id = $1
      )
      SELECT m.id, m.name, m.alias, m.series, m.icon_url, m.upstream_model_id, m.benchmark_rankings, p.base_url, p.format, p.endpoints, p.name AS provider_name, r.settings
      FROM (SELECT model_id, MIN(sort_order) AS sort_order FROM bound_models GROUP BY model_id) b
      JOIN models m ON m.id = b.model_id AND m.enabled = TRUE
      JOIN providers p ON p.id = m.provider AND p.enabled = TRUE
      LEFT JOIN api_key_model_route_parameters r ON r.api_key_id = $1 AND r.model_id = m.id
      WHERE EXISTS (
        SELECT 1 FROM team_models tm JOIN user_teams ut ON ut.team_id = tm.team_id
        WHERE tm.model_id = m.id AND tm.enabled = TRUE AND ut.user_id = $2
      )
      ORDER BY b.sort_order NULLS LAST, m.name, m.id
    `, [access.id, access.owner_user_id]);
    const models = rows.map(row => ({
      id: row.id,
      name: row.name,
      alias: row.alias,
      series: row.series,
      icon_url: row.icon_url,
      upstream_model_id: row.upstream_model_id,
      benchmark_rankings: row.benchmark_rankings,
      provider_name: row.provider_name,
      provider_base_url: row.base_url || '',
      options: configuredRouteParameterOptions(row),
      settings: row.settings || {},
    }));
    await attachBenchmarkRankings(pool, models);
    await attachModelSeriesIcons(pool, models);
    for (const model of models) {
      model.benchmark_rankings = model.benchmark_rankings || [];
      model.series_icon_url = model.series_icon_url || '';
    }
    return res.json({ models });
  } catch (error) {
    Logger.error('[读取模型路由参数] 错误:', error);
    return res.status(500).json({ error: '服务器错误' });
  }
});

router.put(routeParametersPath, requireAuth, auditMiddleware(ACTIONS.API_KEY_MODELS, {
  resourceType: 'api_key',
  resourceIdFrom: req => req.params.id,
  descriptionFrom: req => `更新 API Key #${req.params.id} 模型路由参数`,
  detailsFrom: req => ({ model_id: req.body?.modelId }),
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, {}, async (db, reply, invalidateAfterCommit, access) => {
      const { modelId, settings } = req.body || {};
      if (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 100) {
        return reply.status(400).json({ error: '请选择模型' });
      }
      const check = await assertOwnerCanUseModel(modelId, access.owner_user_id, db);
      if (check.error) return reply.status(check.status).json({ error: check.error });
      const parsed = parseRouteParameters(settings, configuredRouteParameterOptions(check.row));
      if (!parsed) return reply.status(400).json({ error: '模型不支持所选的路由参数' });
      if (Object.keys(parsed).length === 0) {
        await db.query('DELETE FROM api_key_model_route_parameters WHERE api_key_id = $1 AND model_id = $2', [access.id, modelId]);
      } else {
        await db.query(`
          INSERT INTO api_key_model_route_parameters (api_key_id, model_id, settings) VALUES ($1, $2, $3)
          ON CONFLICT (api_key_id, model_id) DO UPDATE SET settings = EXCLUDED.settings
        `, [access.id, modelId, parsed]);
      }
      invalidateAfterCommit(access.id, { action: 'updated', payload: { fields: ['route_parameters'] } });
      const model = { ...check.row };
      await attachBenchmarkRankings(db, [model], { inTransaction: true });
      await attachModelSeriesIcons(db, [model], { inTransaction: true });
      return reply.json({
        success: true,
        settings: parsed,
        model_id: model.id,
        name: model.name || model.id,
        series: model.series,
        icon_url: model.icon_url || '',
        series_icon_url: model.series_icon_url || '',
        provider_name: model.provider_name || '',
        provider_base_url: model.provider_base_url || model.base_url || '',
        benchmark_rankings: model.benchmark_rankings || [],
      });
    });
  } catch (error) {
    Logger.error('[保存模型路由参数] 错误:', error);
    return res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
