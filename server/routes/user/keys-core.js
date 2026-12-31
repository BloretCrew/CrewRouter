'use strict';

// 用户端 子路由：keys-core

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const apiKeyPermissions = require('../../utils/api-key-permissions');
const { attachExpectedMultiplier } = require('../../utils/expected-multiplier');
const { attachBenchmarkRankings } = require('../../utils/benchmark-rankings');
const { attachModelSeriesIcons } = require('../../utils/model-series');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');

const { getApiKeyAccess, withApiKeyWrite } = require('./shared');
const { encryptApiKeySecret, revealApiKeySecret } = require('../../utils/api-key-secret');
const githubOidc = require('../../utils/github-oidc');

// 模型调用可用率（平台全局，近 N 天日聚合）
router.get('/models/uptime', requireAuth, async (req, res) => {
  try {
    const { getModelUptime, DEFAULT_DAYS } = require('../../utils/model-uptime');
    const ids = String(req.query.ids || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 200);
    const days = parseInt(req.query.days, 10) || DEFAULT_DAYS;
    const data = await getModelUptime(ids, days);
    res.json(data);
  } catch (error) {
    Logger.error('[模型 uptime 批量] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/models/:id/uptime', requireAuth, async (req, res) => {
  try {
    const { getModelUptimeDetail, DEFAULT_DAYS } = require('../../utils/model-uptime');
    const days = parseInt(req.query.days, 10) || DEFAULT_DAYS;
    const providerId = typeof req.query.provider_id === 'string' ? req.query.provider_id : '';
    const data = await getModelUptimeDetail(req.params.id, days, { providerId });
    res.json(data);
  } catch (error) {
    Logger.error('[模型 uptime 详情] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取用户模型列表
router.get('/models', requireAuth, async (req, res) => {
  try {
    // 文档页只需要模型标识、供应商和价格；避免旧实例缺少可选迁移列时整页失败。
    const result = await pool.query(
      `SELECT DISTINCT m.id,
        COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS upstream_model_id,
        m.name,
        m.alias,
        m.series,
        m.icon_url,
        m.benchmark_rankings,
        m.provider,
        p.name AS provider_name,
        p.base_url AS provider_base_url,
        p.multiplier_rules AS provider_multiplier_rules,
        m.input_price_per_1k_tokens,
        m.output_price_per_1k_tokens,
        m.model_multiplier,
        m.cache_multiplier,
        m.billing_mode,
        COALESCE(m.output_kind, 'chat') AS output_kind
       FROM models m
       JOIN providers p ON m.provider = p.id AND p.enabled = TRUE
       JOIN team_models tm ON tm.model_id = m.id AND tm.enabled = TRUE
       JOIN user_teams ut ON ut.team_id = tm.team_id AND ut.user_id = $1
       WHERE m.enabled = TRUE
       ORDER BY m.name`,
      [req.authUser.id]
    );
    await attachExpectedMultiplier(pool, result.rows);
    await attachBenchmarkRankings(pool, result.rows);
    await attachModelSeriesIcons(pool, result.rows);
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取模型列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取用户API密钥（含用量统计）
router.get('/api-keys', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        ak.id,
        ak.name,
        COALESCE(ak.key_group, '') AS key_group,
        ak.key_prefix,
        ak.key_value,
        ak.key_encrypted,
        ak.permissions,
        ak.custom_model_name,
        ak.current_model_id,
        ak.last_used_at,
        ak.is_system,
        ak.created_at,
        ak.last_used_at,
        ak.expires_at,
        ak.signature_enabled,
        ak.signature_template,
        owner.api_signature_enabled AS api_signature_enabled,
        owner.api_signature_template AS api_signature_template,
        ak.quota_warning_enabled,
        ak.swallow_images,
        ak.max_concurrency,
        ak.no_queue,
        ak.max_sessions,
        ak.session_idle_ttl_seconds,
        ak.mask_mode,
        ak.crewrouter_commands,
        ak.github_oidc_enabled,
        ak.github_oidc_repositories,
        ak.enabled,
        ak.schedule_enabled,
        ak.schedule_on_time,
        ak.schedule_off_time,
        ak.schedule_days,
        ak.schedule_timezone,
        COALESCE(m.name, rg_current.name) AS current_model_name,
        COALESCE(m.series, CASE WHEN rg_current.id IS NOT NULL THEN 'virtual-model' END) AS current_model_series,
        COALESCE(m.upstream_model_id, rg_current.id) AS current_model_upstream_model_id,
        m.alias AS current_model_alias,
        m.icon_url AS current_model_icon_url,
        m.benchmark_rankings AS current_model_benchmark_rankings,
        COALESCE(p.name, CASE WHEN rg_current.id IS NOT NULL THEN '虚拟模型' END) AS current_model_provider_name,
        p.base_url AS current_model_provider_base_url,
        mtr.ok AS current_model_test_ok,
        mtr.latency_ms AS current_model_test_latency_ms,
        mtr.tokens_per_second AS current_model_test_tokens_per_second,
        mtr.tested_at AS current_model_test_tested_at,
        COALESCE(usage_agg.total_tokens, 0) AS total_tokens,
        COALESCE(usage_agg.total_cost, 0) AS total_cost,
        COALESCE(usage_agg.total_requests, 0) AS total_requests,
        COALESCE(tag_agg.tags, '[]'::jsonb) AS tags,
        COALESCE(queue_agg.model_queue, '[]'::jsonb) AS model_queue,
        COALESCE(harness_agg.harness_models, '[]'::jsonb) AS harness_models,
        CASE WHEN to_regclass('api_key_request_model_bindings') IS NOT NULL
          THEN COALESCE(request_model_agg.request_model_bindings, '[]'::jsonb) END AS request_model_bindings,
        jsonb_build_object('id', owner.id, 'username', owner.username, 'email', owner.email) AS owner,
        COALESCE(member_agg.members, '[]'::jsonb) AS members,
        COALESCE(member_agg.member_count, 0) AS member_count,
        (ak.user_id = $1) AS is_owner,
        (ak.user_id <> $1) AS is_co_key,
        CASE
          WHEN ak.user_id <> $1 OR COALESCE(member_agg.member_count, 0) > 0 THEN 'co_key'
          ELSE 'normal'
        END AS key_type,
        CASE
          WHEN ak.user_id = $1 AND COALESCE(member_agg.member_count, 0) > 0 THEN 'owner'
          WHEN ak.user_id <> $1 THEN 'member'
          ELSE NULL
        END AS co_key_role
      FROM api_keys ak
      JOIN users owner ON owner.id = ak.user_id
      LEFT JOIN api_key_user_orders uko ON uko.api_key_id = ak.id AND uko.user_id = $1
      LEFT JOIN models m ON ak.current_model_id = m.id
      LEFT JOIN (SELECT s.id, COALESCE(NULLIF(t.config->>'name',''), s.name) AS name FROM shortcuts s JOIN shortcut_triggers t ON t.shortcut_id = s.id AND t.type = 'virtual_model' AND t.enabled = TRUE WHERE s.enabled = TRUE AND s.draft = FALSE) rg_current ON ak.current_model_id IN (('virtual/' || rg_current.id), ('group/' || rg_current.id))
      LEFT JOIN providers p ON m.provider = p.id
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      LEFT JOIN (
        SELECT
          api_key_id,
          SUM(tokens_used) AS total_tokens,
          SUM(cost) AS total_cost,
          COUNT(*) AS total_requests
        FROM usage_records
        GROUP BY api_key_id
      ) usage_agg ON ak.id = usage_agg.api_key_id
      LEFT JOIN (
        SELECT akm.api_key_id,
               jsonb_agg(
                 jsonb_build_object(
                   'model_id', akm.model_id,
                   'name', COALESCE(qm.name, qrg.name),
                   'series', COALESCE(qm.series, CASE WHEN qrg.id IS NOT NULL THEN 'virtual-model' END),
                   'icon_url', qm.icon_url,
                   'upstream_model_id', COALESCE(qm.upstream_model_id, qrg.id),
                   'alias', qm.alias,
                   'benchmark_rankings', qm.benchmark_rankings,
                   'provider_name', COALESCE(qp.name, CASE WHEN qrg.id IS NOT NULL THEN '虚拟模型' END),
                   'provider_base_url', qp.base_url,
                   'sort_order', akm.sort_order
                 ) ORDER BY akm.sort_order ASC, akm.id ASC
               ) AS model_queue
        FROM api_key_models akm
        LEFT JOIN models qm ON qm.id = akm.model_id
        LEFT JOIN (SELECT s.id, COALESCE(NULLIF(t.config->>'name',''), s.name) AS name FROM shortcuts s JOIN shortcut_triggers t ON t.shortcut_id = s.id AND t.type = 'virtual_model' AND t.enabled = TRUE WHERE s.enabled = TRUE AND s.draft = FALSE) qrg ON akm.model_id IN (('virtual/' || qrg.id), ('group/' || qrg.id))
        LEFT JOIN providers qp ON qp.id = qm.provider
        WHERE akm.enabled IS DISTINCT FROM FALSE
        GROUP BY akm.api_key_id
      ) queue_agg ON queue_agg.api_key_id = ak.id
      LEFT JOIN (
        SELECT akhm.api_key_id,
               jsonb_agg(
                 jsonb_build_object(
                   'harness', akhm.harness,
                   'model_id', akhm.model_id,
                   'name', COALESCE(hm.name, hrg.name),
                   'series', COALESCE(hm.series, CASE WHEN hrg.id IS NOT NULL THEN 'virtual-model' END),
                   'icon_url', hm.icon_url,
                   'upstream_model_id', COALESCE(hm.upstream_model_id, hrg.id),
                   'alias', hm.alias,
                   'benchmark_rankings', hm.benchmark_rankings,
                   'provider_name', COALESCE(hp.name, CASE WHEN hrg.id IS NOT NULL THEN '虚拟模型' END),
                   'provider_base_url', hp.base_url
                 ) ORDER BY akhm.harness ASC
               ) AS harness_models
        FROM api_key_harness_models akhm
        LEFT JOIN models hm ON hm.id = akhm.model_id
        LEFT JOIN (SELECT s.id, COALESCE(NULLIF(t.config->>'name',''), s.name) AS name FROM shortcuts s JOIN shortcut_triggers t ON t.shortcut_id = s.id AND t.type = 'virtual_model' AND t.enabled = TRUE WHERE s.enabled = TRUE AND s.draft = FALSE) hrg ON akhm.model_id IN (('virtual/' || hrg.id), ('group/' || hrg.id))
        LEFT JOIN providers hp ON hm.provider = hp.id
        GROUP BY akhm.api_key_id
      ) harness_agg ON harness_agg.api_key_id = ak.id
      LEFT JOIN (
        SELECT b.api_key_id,
               jsonb_agg(jsonb_build_object(
                 'request_model_name', b.request_model_name,
                 'harness', b.harness,
                 'model_id', b.model_id,
                 'name', COALESCE(bm.name, brg.name),
                 'series', COALESCE(bm.series, CASE WHEN brg.id IS NOT NULL THEN 'virtual-model' END),
                 'icon_url', bm.icon_url,
                 'upstream_model_id', COALESCE(bm.upstream_model_id, brg.id),
                 'alias', bm.alias,
                 'benchmark_rankings', bm.benchmark_rankings,
                 'provider_name', COALESCE(bp.name, CASE WHEN brg.id IS NOT NULL THEN '虚拟模型' END),
                 'provider_base_url', bp.base_url,
                 'created_at', b.created_at,
                 'last_used_at', b.last_used_at
               ) ORDER BY b.request_model_name, b.harness NULLS FIRST) AS request_model_bindings
        FROM api_key_request_model_bindings b
        LEFT JOIN models bm ON bm.id = b.model_id
        LEFT JOIN (SELECT s.id, COALESCE(NULLIF(t.config->>'name',''), s.name) AS name FROM shortcuts s JOIN shortcut_triggers t ON t.shortcut_id = s.id AND t.type = 'virtual_model' AND t.enabled = TRUE WHERE s.enabled = TRUE AND s.draft = FALSE) brg ON b.model_id IN (('virtual/' || brg.id), ('group/' || brg.id))
        LEFT JOIN providers bp ON bp.id = bm.provider
        GROUP BY b.api_key_id
      ) request_model_agg ON request_model_agg.api_key_id = ak.id
      LEFT JOIN (
        SELECT akt.api_key_id,
               jsonb_agg(jsonb_build_object('id', kt.id, 'name', kt.name, 'color', kt.color) ORDER BY kt.sort_order) AS tags
        FROM api_key_tags akt
        JOIN key_tags kt ON akt.tag_id = kt.id
        GROUP BY akt.api_key_id
      ) tag_agg ON ak.id = tag_agg.api_key_id
      LEFT JOIN (
        SELECT akmem.api_key_id,
               COUNT(*)::int AS member_count,
               jsonb_agg(jsonb_build_object('id', u.id, 'username', u.username, 'email', u.email)
                         ORDER BY akmem.created_at, u.id) AS members
        FROM api_key_members akmem
        JOIN users u ON u.id = akmem.user_id
        GROUP BY akmem.api_key_id
      ) member_agg ON member_agg.api_key_id = ak.id
      WHERE ak.user_id = $1
         OR EXISTS (SELECT 1 FROM api_key_members mine WHERE mine.api_key_id = ak.id AND mine.user_id = $1)
      ORDER BY COALESCE(uko.sort_order, 2147483647) ASC, ak.created_at DESC
    `, [req.authUser.id]);
    const actor = req.authActor;
    const canSeeSecret = actor?.type === 'oauth_app' ? actor.scopes.includes('keys:manage')
      : actor?.type !== 'api_key' || (actor.key?.permissions || []).includes('keys.secret');
    const rows = result.rows.map(row => {
      const { key_encrypted, ...rest } = row;
      const canReveal = rest.is_owner === true && canSeeSecret;
      return {
        ...rest,
        permissions: Array.isArray(rest.permissions) ? rest.permissions : [],
        key_value: canReveal ? revealApiKeySecret({ key_value: rest.key_value, key_encrypted }) : null,
      };
    });
    const pendingRows = rows.map(row => {
      const currentModel = row.current_model_name ? {
        id: row.current_model_id,
        model_id: row.current_model_id,
        name: row.current_model_name,
        series: row.current_model_series,
        upstream_model_id: row.current_model_upstream_model_id,
        alias: row.current_model_alias,
        icon_url: row.current_model_icon_url,
        provider_name: row.current_model_provider_name || '',
        provider_base_url: row.current_model_provider_base_url || '',
        benchmark_rankings: row.current_model_benchmark_rankings
      } : null;
      const models = [
        currentModel,
        ...(Array.isArray(row.model_queue) ? row.model_queue : []),
        ...(Array.isArray(row.harness_models) ? row.harness_models : []),
        ...(Array.isArray(row.request_model_bindings) ? row.request_model_bindings : [])
      ].filter(Boolean);
      return { row, currentModel, models };
    });
    const allModels = pendingRows.flatMap(item => item.models);
    if (allModels.length) {
      await attachBenchmarkRankings(pool, allModels);
      await attachModelSeriesIcons(pool, allModels);
    }
    for (const { row, currentModel, models } of pendingRows) {
      if (currentModel) {
        row.current_model_series_icon_url = currentModel.series_icon_url || '';
        row.current_model_benchmark_rankings = currentModel.benchmark_rankings || [];
      } else {
        row.current_model_series_icon_url = '';
      }
      const shared = models.find(model => !Object.prototype.hasOwnProperty.call(model, 'harness'));
      if (shared) row.current_model_series_icon_url ||= shared.series_icon_url || '';
    }
    res.json(rows);
  } catch (error) {
    Logger.error('[获取API密钥] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 拖拽排序：保存当前用户视角的 API Key 顺序（每用户独立，Co-Key 顺序不共享）
router.put('/api-keys/reorder', requireAuth, auditMiddleware(ACTIONS.API_KEY_UPDATE, {
  resourceType: 'api_key',
  descriptionFrom: () => `拖拽调整 API Key 排序`,
  detailsFrom: (req) => ({ ordered_ids: req.body?.orderedIds }),
}), async (req, res) => {
  const client = await pool.connect();
  try {
    const orderedIds = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds.map(Number).filter(Number.isFinite) : [];
    if (!orderedIds.length) {
      return res.status(400).json({ error: '请提供 Key 顺序' });
    }
    const userId = req.authUser.id;
    await client.query('BEGIN');
    // 当前用户可见的全部 Key（自有 + Co-Key 成员）
    const visible = await client.query(`
      SELECT ak.id FROM api_keys ak
      WHERE ak.user_id = $1
         OR EXISTS (SELECT 1 FROM api_key_members m WHERE m.api_key_id = ak.id AND m.user_id = $1)
    `, [userId]);
    const visibleSet = new Set(visible.rows.map(r => r.id));
    let order = 0;
    for (const id of orderedIds) {
      if (!visibleSet.has(id)) continue;
      await client.query(`
        INSERT INTO api_key_user_orders (user_id, api_key_id, sort_order, updated_at)
        VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
        ON CONFLICT (user_id, api_key_id)
        DO UPDATE SET sort_order = EXCLUDED.sort_order, updated_at = CURRENT_TIMESTAMP
      `, [userId, id, order++]);
    }
    // 未出现在列表中的可见 Key 追加到末尾
    const listed = new Set(orderedIds.filter(id => visibleSet.has(id)));
    for (const id of visibleSet) {
      if (!listed.has(id)) {
        await client.query(`
          INSERT INTO api_key_user_orders (user_id, api_key_id, sort_order, updated_at)
          VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
          ON CONFLICT (user_id, api_key_id)
          DO UPDATE SET sort_order = EXCLUDED.sort_order, updated_at = CURRENT_TIMESTAMP
        `, [userId, id, order++]);
      }
    }
    await client.query('COMMIT');
    Logger.info(`[API Key 排序] 用户 ${req.authUser.username} 更新了 ${order} 个 Key 的个人顺序`);
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error('[API Key 排序] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  } finally {
    client.release();
  }
});

// 创建API密钥（无需审批，自动发放）
router.post('/api-keys', requireAuth, auditMiddleware(ACTIONS.API_KEY_CREATE, {
  resourceType: 'api_key',
  resourceIdFrom: (req, res) => res._logBody?.id,
  descriptionFrom: (req, res) => `创建 API Key「${req.body?.name || 'API Key'}」`,
}), async (req, res) => {
  const { name, expiresIn, customModelName, permissions } = req.body;

  try {
    const actor = req.authActor || { type: 'session', user: req.authUser, key: null };
    const isKeyActor = actor.type === 'api_key';
    if (isKeyActor && Array.isArray(permissions) && permissions.length > 0
        && !(actor.key?.permissions || []).includes('keys.permissions')) {
      return res.status(403).json({ error: '没有修改密钥权限的权限', code: 'permission_denied' });
    }
    // 未显式传权限时：session 创建默认打开网关权限；Key 身份创建默认全关，
    // 避免只有 keys.write 的 Key 通过新建 Key 获得自身没有的网关权限。
    const requestedPermissions = permissions === undefined
      ? (isKeyActor ? [] : apiKeyPermissions.defaultPermissions())
      : permissions;
    const grant = apiKeyPermissions.validateGrant(requestedPermissions, {
      isAdmin: req.authUser?.isAdmin === true,
      currentPermissions: isKeyActor ? (actor.key?.permissions || []) : null,
      actorType: isKeyActor ? 'api_key' : 'session',
    });
    if (!grant.ok) return res.status(403).json({ error: grant.error, code: 'permission_denied' });

    const oidcBinding = githubOidc.validateKeyBinding({
      enabled: req.body?.githubOidcEnabled === true,
      repositories: req.body?.githubOidcRepositories,
    });
    if (oidcBinding.error) return res.status(400).json({ error: oidcBinding.error });
    if (oidcBinding.value.enabled && !grant.value.includes('gateway.chat')) {
      return res.status(400).json({ error: '开启 GitHub Actions 免密调用需要勾选网关权限（gateway.chat）' });
    }

    const crypto = require('crypto');
    const hash = crypto.randomBytes(24).toString('hex');
    const rawKey = `sk-${hash}`;
    const keyPrefix = rawKey.substring(0, 12);
    const keyHash = require('../../utils/key-hash').sha256Hex(rawKey);

    let expiresAt = null;
    if (expiresIn) {
      expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + parseInt(expiresIn));
    }

    const result = await pool.query(
      `INSERT INTO api_keys
         (user_id, key_hash, key_prefix, name, expires_at, custom_model_name, quota_warning_enabled, crewrouter_commands, permissions, key_group, key_encrypted)
       VALUES ($1, $2, $3, $4, $5, $6, FALSE, FALSE, $7::jsonb, $8, $9)
       RETURNING id, name, key_prefix, custom_model_name, created_at, expires_at, permissions, key_group`,
      [req.authUser.id, keyHash, keyPrefix, name || 'API Key', expiresAt, customModelName || 'claude-fable-5', JSON.stringify(grant.value), typeof req.body?.key_group === 'string' ? req.body.key_group.trim().slice(0, 100) : '', encryptApiKeySecret(rawKey)]
    );
    if (oidcBinding.value.enabled || oidcBinding.value.repositories.length) {
      await pool.query(
        `UPDATE api_keys SET github_oidc_enabled = $1, github_oidc_repositories = $2::jsonb WHERE id = $3`,
        [oidcBinding.value.enabled, JSON.stringify(oidcBinding.value.repositories), result.rows[0].id]
      );
    }

    // 插件 apikey:created 钩子：创建后回调（异步、错误隔离）
    try {
      const pluginHooks = require('../../plugins/hooks');
      if (pluginHooks.hasSubscribers('apikey:created')) {
        await pluginHooks.apply('apikey:created', {}, {
          keyId: result.rows[0].id,
          keyPrefix: result.rows[0].key_prefix,
          userId: req.authUser.id,
          username: req.authUser.username,
          name: name || 'API Key',
        });
      }
    } catch (err) {
      Logger.warn(`[apikey:created] 钩子异常: ${err.message}`);
    }
    try {
      const { emitKeyLifecycle, emitKeyEvent } = require('../../utils/plugin-key-events');
      await emitKeyLifecycle('created', {
        keyId: result.rows[0].id, keyPrefix: result.rows[0].key_prefix,
        userId: req.authUser?.id ?? null, username: req.authUser?.username || null,
        name: name || 'API Key',
      });
      emitKeyEvent('apikey.created.v1', {
        keyId: result.rows[0].id, keyPrefix: result.rows[0].key_prefix,
        userId: req.authUser?.id ?? null, observedAt: new Date().toISOString(),
      });
    } catch (err) {
      Logger.warn(`[apikey:created] 生命周期分发异常: ${err.message}`);
    }

    res.json({
      ...result.rows[0],
      github_oidc_enabled: oidcBinding.value.enabled,
      github_oidc_repositories: oidcBinding.value.repositories,
      key: rawKey,
    });
  } catch (error) {
    Logger.error('[创建API密钥] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// Co-Key 成员管理：仅发起者可添加和移除成员。
router.get('/api-keys/:id/members', requireAuth, async (req, res) => {
  try {
    const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!access) return res.status(404).json({ error: '密钥不存在' });
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, akmem.created_at
       FROM api_key_members akmem
       JOIN users u ON u.id = akmem.user_id
       WHERE akmem.api_key_id = $1
       ORDER BY akmem.created_at, u.id`,
      [req.params.id]
    );
    res.json({ is_owner: access.is_owner, members: result.rows });
  } catch (error) {
    Logger.error('[获取 Co-Key 成员] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/api-keys/:id/members', requireAuth, auditMiddleware(ACTIONS.COKEY_MEMBER_ADD, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req, res) => `添加共同成员「${res._logBody?.username || req.body?.identity}」`,
  detailsFrom: (req, res) => ({ identity: req.body?.identity, member_id: res._logBody?.id, member: res._logBody?.username }),
}), async (req, res) => {
  const identity = String(req.body?.identity || '').trim().toLowerCase();
  if (!identity) return res.status(400).json({ error: '请输入完整用户名或邮箱' });
  try {
    return await withApiKeyWrite(req, res, { ownerOnly: true }, async (db, res, invalidateAfterCommit, lockedKeyAccess) => {
      const access = lockedKeyAccess;
      const userResult = await db.query(
        `SELECT id, username, email FROM users
         WHERE LOWER(username) = $1 OR LOWER(email) = $1
         LIMIT 1`,
        [identity]
      );
      const member = userResult.rows[0];
      if (!member) return res.status(404).json({ error: '用户不存在，请输入完整用户名或邮箱' });
      if (Number(member.id) === Number(access.owner_user_id)) {
        return res.status(400).json({ error: '发起者无需添加为共同成员' });
      }
      const inserted = await db.query(
        `INSERT INTO api_key_members (api_key_id, user_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING created_at`,
        [req.params.id, member.id]
      );
      if (inserted.rowCount === 0) return res.status(409).json({ error: '该用户已是共同成员' });
      res.status(201).json({ ...member, created_at: inserted.rows[0].created_at });
    });
  } catch (error) {
    Logger.error('[添加 Co-Key 成员] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.delete('/api-keys/:id/members/:userId(\\d+)', requireAuth, auditMiddleware(ACTIONS.COKEY_MEMBER_REMOVE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `移除共同成员 #${req.params.userId}`,
  detailsFrom: (req) => ({ member_user_id: req.params.userId }),
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, { ownerOnly: true }, async (db, res, invalidateAfterCommit) => {
      const result = await db.query(
        'DELETE FROM api_key_members WHERE api_key_id = $1 AND user_id = $2 RETURNING user_id',
        [req.params.id, req.params.userId]
      );
      if (result.rowCount === 0) return res.status(404).json({ error: '共同成员不存在' });
      res.json({ success: true });
    });
  } catch (error) {
    Logger.error('[移除 Co-Key 成员] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 共同成员主动退出 Co-Key。身份固定取当前 session，不能代替其他成员退出。
router.delete('/api-keys/:id/members/me', requireAuth, auditMiddleware(ACTIONS.COKEY_MEMBER_LEAVE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `退出 Co-Key #${req.params.id}`,
  detailsFrom: (req) => ({ member_user_id: req.authUser?.id }),
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, { memberOnly: true }, async (db, res, invalidateAfterCommit) => {
      const result = await db.query(
        'DELETE FROM api_key_members WHERE api_key_id = $1 AND user_id = $2 RETURNING api_key_id',
        [req.params.id, req.authUser.id]
      );
      if (result.rowCount === 0) return res.status(404).json({ error: '您不是该 Co-Key 的共同成员' });
      res.json({ success: true, api_key_id: result.rows[0].api_key_id });
    });
  } catch (error) {
    Logger.error('[退出 Co-Key] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 删除API密钥（仅发起者，无系统保留限制，删光亦可）
router.delete('/api-keys/:id', requireAuth, auditMiddleware(ACTIONS.API_KEY_DELETE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除 API Key #${req.params.id}`,
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, { ownerOnly: true, deniedStatus: 404, deniedMessage: '密钥不存在或无权删除' }, async (db, res, invalidateAfterCommit) => {
      const client = db;
      const owned = await client.query(
        'SELECT id, name, key_prefix FROM api_keys WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [req.params.id, req.authUser.id]
      );
      // CrewRouter 内部密钥受保护：禁止删除（客户端上报/凭证依赖此 key）
      if (/^crewrouter$/i.test(String(owned.rows[0].name || ''))) {
        return res.status(403).json({ error: 'CrewRouter 密钥为系统依赖，禁止删除' });
      }
      // 历史库可能仍是 RESTRICT 外键：先断开用量关联，再删密钥
      await client.query('UPDATE usage_records SET api_key_id = NULL WHERE api_key_id = $1', [req.params.id]);
      await client.query('DELETE FROM api_keys WHERE id = $1 AND user_id = $2', [req.params.id, req.authUser.id]);

      invalidateAfterCommit(Number(req.params.id), { action: 'deleted', payload: { keyPrefix: owned.rows[0]?.key_prefix || '', name: owned.rows[0]?.name || '' } });
      res.json({ success: true });
    });
  } catch (error) {
    Logger.error('[删除API密钥] 错误:', error);
    res.status(500).json({ error: '删除失败：存在关联数据，请稍后重试' });
  }
});

// 更新API密钥设置（显示名称、虚拟模型名称等）
router.put('/api-keys/:id', requireAuth, auditMiddleware(ACTIONS.API_KEY_UPDATE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新 API Key #${req.params.id} 设置`,
  detailsFrom: (req) => ({ name: req.body?.name, custom_model_name: req.body?.customModelName, permissions: req.body?.permissions }),
}), async (req, res) => {
  const { customModelName, name, permissions } = req.body || {};
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit, access) => {
      // CrewRouter 内部密钥受保护：禁止改名（含改出/改成 CrewRouter）
      const cur = await db.query('SELECT name FROM api_keys WHERE id = $1', [req.params.id]);
      if (/^crewrouter$/i.test(String(cur.rows[0]?.name || '')) && name !== undefined) {
        return res.status(403).json({ error: 'CrewRouter 密钥为系统依赖，禁止改名' });
      }
      if (name !== undefined && /^crewrouter$/i.test(String(name ?? '').trim())) {
        return res.status(400).json({ error: '不能使用保留名称 CrewRouter' });
      }
      const sets = [];
      const params = [];
      let idx = 1;

      if (req.body?.key_group !== undefined) {
        if (!access?.is_owner) return res.status(403).json({ error: '仅发起者可管理密钥分组', code: 'owner_required' });
        if (typeof req.body.key_group !== 'string' || req.body.key_group.length > 100) {
          return res.status(400).json({ error: '分组名称必须为 100 个字符以内的文本' });
        }
        sets.push(`key_group = $${idx++}`);
        params.push(req.body.key_group.trim());
      }
      if (name !== undefined) {
        const trimmed = String(name ?? '').trim();
        if (!trimmed) {
          return res.status(400).json({ error: '名称不能为空' });
        }
        if (trimmed.length > 100) {
          return res.status(400).json({ error: '名称过长（最多 100 字）' });
        }
        sets.push(`name = $${idx++}`);
        params.push(trimmed);
      }
      if (customModelName !== undefined) {
        sets.push(`custom_model_name = $${idx++}`);
        params.push(customModelName || 'claude-fable-5');
      }
      if (permissions !== undefined) {
        if (!access?.is_owner) {
          return res.status(403).json({ error: '仅发起者可修改密钥权限', code: 'owner_required' });
        }
        const actor = req.authActor || { type: 'session', user: req.authUser, key: null };
        if (actor.type === 'api_key' && !(actor.key?.permissions || []).includes('keys.permissions')) {
          return res.status(403).json({ error: '没有修改密钥权限的权限', code: 'permission_denied' });
        }
        const grant = apiKeyPermissions.validateGrant(permissions, {
          isAdmin: req.authUser?.isAdmin === true,
          currentPermissions: actor.type === 'api_key' ? (actor.key?.permissions || []) : null,
          actorType: actor.type === 'api_key' ? 'api_key' : 'session',
        });
        if (!grant.ok) return res.status(403).json({ error: grant.error, code: 'permission_denied' });
        sets.push(`permissions = $${idx++}::jsonb`);
        params.push(JSON.stringify(grant.value));
      }
      if (!sets.length) {
        return res.status(400).json({ error: '无更新字段' });
      }

      params.push(req.params.id);
      const result = await db.query(
        `UPDATE api_keys SET ${sets.join(', ')}
         WHERE id = $${idx}
         RETURNING id, name, key_prefix, custom_model_name, permissions, key_group`,
        params
      );
      // 名称可能进入签名等缓存字段
      invalidateAfterCommit(parseInt(req.params.id, 10), {
        action: 'updated',
        payload: { keyPrefix: result.rows[0].key_prefix || '', fields: Object.keys(req.body || {}) },
      });
      res.json(result.rows[0]);
    });
  } catch (error) {
    Logger.error('[更新API密钥] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 设置单 Key 的 GitHub Actions OIDC 免密调用：仅发起者可修改
router.put('/api-keys/:id/github-oidc', requireAuth, auditMiddleware(ACTIONS.API_KEY_UPDATE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新 API Key #${req.params.id} GitHub Actions OIDC 设置`,
  detailsFrom: (req) => ({ enabled: !!(req.body?.enabled ?? req.body?.github_oidc_enabled) }),
}), async (req, res) => {
  const binding = githubOidc.validateKeyBinding({
    enabled: req.body?.enabled ?? req.body?.github_oidc_enabled,
    repositories: req.body?.repositories ?? req.body?.github_oidc_repositories,
  });
  if (binding.error) return res.status(400).json({ error: binding.error });
  try {
    return await withApiKeyWrite(req, res, { ownerOnly: true, deniedMessage: '仅发起者可修改 GitHub Actions OIDC 设置' }, async (db, res, invalidateAfterCommit) => {
      const current = await db.query('SELECT permissions FROM api_keys WHERE id = $1', [req.params.id]);
      const perms = Array.isArray(current.rows[0]?.permissions) ? current.rows[0].permissions : [];
      if (binding.value.enabled && !perms.includes('gateway.chat')) {
        return res.status(400).json({ error: '开启 GitHub Actions 免密调用需要此 Key 已开启网关权限（gateway.chat）' });
      }
      const result = await db.query(
        `UPDATE api_keys SET github_oidc_enabled = $1, github_oidc_repositories = $2::jsonb
         WHERE id = $3 RETURNING github_oidc_enabled, github_oidc_repositories`,
        [binding.value.enabled, JSON.stringify(binding.value.repositories), req.params.id]
      );
      invalidateAfterCommit(parseInt(req.params.id, 10), {
        action: 'updated',
        payload: { field: 'github_oidc_enabled', value: binding.value.enabled },
      });
      res.json({ success: true, ...result.rows[0] });
    });
  } catch (error) {
    Logger.error('[更新密钥 GitHub OIDC 设置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 轮换 API Key 明文：仅发起者可操作；旧 Key 立即失效，新明文仅在本次响应返回
router.post('/api-keys/:id/rotate', requireAuth, auditMiddleware(ACTIONS.API_KEY_UPDATE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `轮换 API Key #${req.params.id} 密钥`,
}), async (req, res) => {
  try {
    return await withApiKeyWrite(req, res, { ownerOnly: true }, async (db, res, invalidateAfterCommit) => {
      const crypto = require('crypto');
      const rawKey = `sk-${crypto.randomBytes(24).toString('hex')}`;
      const keyPrefix = rawKey.substring(0, 12);
      const keyHash = require('../../utils/key-hash').sha256Hex(rawKey);
      const result = await db.query(
        `UPDATE api_keys SET key_hash = $1, key_prefix = $2, key_encrypted = $3 WHERE id = $4
         RETURNING id, name, key_prefix, custom_model_name, permissions, key_group`,
        [keyHash, keyPrefix, encryptApiKeySecret(rawKey), req.params.id]
      );
      if (!result.rows.length) return res.status(404).json({ error: '密钥不存在' });
      invalidateAfterCommit(parseInt(req.params.id, 10), {
        action: 'rotated',
        payload: { keyPrefix, name: result.rows[0].name || '' },
      });
      res.json({ ...result.rows[0], key: rawKey });
    });
  } catch (error) {
    Logger.error('[轮换API密钥] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单个API密钥的详细用量
router.get('/api-keys/:id/usage', requireAuth, async (req, res) => {
  try {
    const keyAccess = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!keyAccess) return res.status(404).json({ error: '密钥不存在' });

    const result = await pool.query(`
      SELECT
        DATE(ur.created_at) AS date,
        ur.model_id,
        m.id AS model_record_id,
        m.name as model_name,
        m.series,
        m.alias,
        m.upstream_model_id,
        m.icon_url,
        s.icon_url AS series_icon_url,
        p.name AS provider_name,
        p.base_url AS provider_base_url,
        SUM(ur.tokens_used) AS tokens,
        SUM(ur.cost) AS cost,
        COUNT(*) AS requests
      FROM usage_records ur
      LEFT JOIN models m ON ur.model_id = m.id
      LEFT JOIN series s ON LOWER(TRIM(s.name)) = LOWER(TRIM(m.series))
      LEFT JOIN providers p ON p.id = m.provider
      WHERE ur.api_key_id = $1
      GROUP BY DATE(ur.created_at), ur.model_id, m.id, m.name, m.series, m.alias,
        m.upstream_model_id, m.icon_url, s.icon_url, p.name, p.base_url
      ORDER BY date DESC
      LIMIT 100
    `, [req.params.id]);
    res.json(await attachModelSeriesIcons(pool, result.rows));
  } catch (error) {
    Logger.error('[获取密钥用量] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
