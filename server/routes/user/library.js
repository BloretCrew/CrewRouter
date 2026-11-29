'use strict';

// 用户端 子路由：library

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');

// ==================== CrewRouter 模型库 ====================
function hasDuplicateIds(ids) {
  return new Set(ids.map(id => String(id))).size !== ids.length;
}

async function ensureUserTeamAccess(userId, teamId) {
  const membership = await pool.query(
    'SELECT 1 FROM user_teams WHERE team_id = $1 AND user_id = $2',
    [teamId, userId]
  );
  return membership.rows.length > 0;
}

async function validateProviderOrder(userId, teamId, providerIds) {
  if (!await ensureUserTeamAccess(userId, teamId)) return false;
  const result = await pool.query(`
    SELECT DISTINCT p.id
    FROM team_models tm
    JOIN models m ON tm.model_id = m.id
    JOIN providers p ON m.provider = p.id
    WHERE tm.team_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE
      AND p.id = ANY($2::VARCHAR[])
  `, [teamId, providerIds]);
  return result.rows.length === providerIds.length;
}

async function validateModelOrder(userId, teamId, providerId, modelIds) {
  if (!await ensureUserTeamAccess(userId, teamId)) return false;
  const result = await pool.query(`
    SELECT m.id
    FROM team_models tm
    JOIN models m ON tm.model_id = m.id
    WHERE tm.team_id = $1 AND m.provider = $2
      AND tm.enabled = TRUE AND m.enabled = TRUE
      AND m.id = ANY($3::VARCHAR[])
  `, [teamId, providerId, modelIds]);
  return result.rows.length === modelIds.length;
}

async function replaceLibraryOrder(client, userId, scope, { teamId, providerId, orderedIds }) {
  if (scope === 'team') {
    await client.query('DELETE FROM user_model_library_team_orders WHERE user_id = $1', [userId]);
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query(
        `INSERT INTO user_model_library_team_orders (user_id, team_id, sort_order, updated_at)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
        [userId, orderedIds[i], i]
      );
    }
    return;
  }

  if (scope === 'provider') {
    await client.query(
      'DELETE FROM user_model_library_provider_orders WHERE user_id = $1 AND team_id = $2',
      [userId, teamId]
    );
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query(
        `INSERT INTO user_model_library_provider_orders (user_id, team_id, provider_id, sort_order, updated_at)
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)`,
        [userId, teamId, orderedIds[i], i]
      );
    }
    return;
  }

  if (scope === 'model') {
    await client.query(
      'DELETE FROM user_model_library_model_orders WHERE user_id = $1 AND team_id = $2 AND provider_id = $3',
      [userId, teamId, providerId]
    );
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query(
        `INSERT INTO user_model_library_model_orders (user_id, team_id, provider_id, model_id, sort_order, updated_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
        [userId, teamId, providerId, orderedIds[i], i]
      );
    }
  }
}

// 校验用户是否有权访问指定 Team 下的供应商
async function validateLibraryProviderAccess(userId, teamId, providerId) {
  if (!await ensureUserTeamAccess(userId, teamId)) return false;
  const result = await pool.query(`
    SELECT 1
    FROM team_models tm
    JOIN models m ON tm.model_id = m.id
    WHERE tm.team_id = $1 AND m.provider = $2
      AND tm.enabled = TRUE AND m.enabled = TRUE
    LIMIT 1
  `, [teamId, providerId]);
  return result.rows.length > 0;
}

// 校验用户是否有权访问指定 Team 下的模型
async function validateLibraryModelAccess(userId, teamId, providerId, modelId) {
  if (!await ensureUserTeamAccess(userId, teamId)) return false;
  const result = await pool.query(`
    SELECT 1
    FROM team_models tm
    JOIN models m ON tm.model_id = m.id
    WHERE tm.team_id = $1 AND m.provider = $2 AND m.id = $3
      AND tm.enabled = TRUE AND m.enabled = TRUE
    LIMIT 1
  `, [teamId, providerId, modelId]);
  return result.rows.length > 0;
}

// 获取文档内容（公开接口）
router.get('/docs-content', async (req, res) => {
  try {
    const result = await pool.query("SELECT value FROM settings WHERE key = 'docs_content'");
    if (result.rows.length > 0) {
      const content = result.rows[0].value;
      res.json(typeof content === 'string' ? JSON.parse(content) : content);
    } else {
      res.json({});
    }
  } catch (error) {
    Logger.error('[获取文档内容] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取当前用户的模型库（根据 user_teams 查询，按 Team 分组）
router.get('/model-library', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    // 获取用户所在的所有 Team
    const userTeamsResult = await pool.query(
      `SELECT t.id, t.name, t.description, t.is_personal, t.is_default,
              uto.sort_order AS custom_sort_order
       FROM teams t
       JOIN user_teams ut ON t.id = ut.team_id
       LEFT JOIN user_model_library_team_orders uto
         ON uto.user_id = $1 AND uto.team_id = t.id
       WHERE ut.user_id = $1
       ORDER BY (uto.sort_order IS NULL) ASC, uto.sort_order ASC, t.is_personal DESC, t.name ASC`,
      [userId]
    );
    const teams = userTeamsResult.rows;

    if (teams.length === 0) {
      return res.json({ teams: [], starred_models: [] });
    }

    // 获取每个 Team 的供应商列表（不含模型明细，模型在展开供应商时按需加载）
    const teamsWithModels = [];
    for (const team of teams) {
      const providersResult = await pool.query(`
        SELECT p.id AS provider_id, p.name AS provider_name, p.notes AS provider_notes,
               p.enabled AS provider_enabled,
               COUNT(tm.model_id) AS model_count,
               COUNT(tm.model_id) FILTER (WHERE umh.model_id IS NULL) AS visible_model_count,
               COUNT(tm.model_id) FILTER (WHERE umh.model_id IS NOT NULL) AS hidden_model_count,
               COUNT(DISTINCT m.series) FILTER (WHERE m.series IS NOT NULL AND m.series <> '') AS series_count,
               COUNT(mtr.model_id) AS test_tested_count,
               COUNT(mtr.model_id) FILTER (WHERE mtr.ok IS TRUE) AS test_success_count,
               COUNT(mtr.model_id) FILTER (WHERE mtr.ok IS FALSE) AS test_failed_count,
               ROUND(AVG(mtr.latency_ms) FILTER (WHERE mtr.ok IS TRUE AND mtr.latency_ms IS NOT NULL)) AS test_avg_latency_ms,
               ROUND(AVG(mtr.tokens_per_second) FILTER (WHERE mtr.ok IS TRUE AND mtr.tokens_per_second IS NOT NULL), 1) AS test_avg_tokens_per_second,
               MAX(mtr.tested_at) AS test_latest_tested_at,
               upo.sort_order AS custom_sort_order,
               (uhp.provider_id IS NOT NULL) AS is_hidden
        FROM team_models tm
        JOIN models m ON tm.model_id = m.id
        JOIN providers p ON m.provider = p.id
        LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
        LEFT JOIN user_model_library_provider_orders upo
          ON upo.user_id = $2 AND upo.team_id = $1 AND upo.provider_id = p.id
        LEFT JOIN user_model_library_hidden_providers uhp
          ON uhp.user_id = $2 AND uhp.team_id = $1 AND uhp.provider_id = p.id
        LEFT JOIN user_model_library_hidden_models umh
          ON umh.user_id = $2 AND umh.team_id = $1 AND umh.provider_id = p.id AND umh.model_id = m.id
        WHERE tm.team_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE
        GROUP BY p.id, p.name, p.notes, p.enabled, upo.sort_order, uhp.provider_id
        ORDER BY (upo.sort_order IS NULL) ASC, upo.sort_order ASC, p.name ASC
      `, [team.id, userId]);

      teamsWithModels.push({
        team_id: team.id,
        team_name: team.name,
        team_description: team.description,
        is_personal: team.is_personal || false,
        is_default: team.is_default || false,
        custom_order: team.custom_sort_order != null,
        providers: providersResult.rows.map(row => {
          const total = parseInt(row.model_count, 10) || 0;
          const visibleTotal = parseInt(row.visible_model_count, 10) || 0;
          const hiddenTotal = parseInt(row.hidden_model_count, 10) || 0;
          const tested = parseInt(row.test_tested_count, 10) || 0;
          const success = parseInt(row.test_success_count, 10) || 0;
          const failed = parseInt(row.test_failed_count, 10) || 0;
          return {
            provider_id: row.provider_id,
            provider_name: row.provider_name,
            provider_notes: row.provider_notes || '',
            provider_enabled: row.provider_enabled,
            is_hidden: !!row.is_hidden,
            model_count: total,
            visible_model_count: visibleTotal,
            hidden_model_count: hiddenTotal,
            series_count: parseInt(row.series_count, 10) || 0,
            custom_order: row.custom_sort_order != null,
            test_summary: {
              total,
              tested,
              success,
              failed,
              untested: Math.max(total - tested, 0),
              avg_latency_ms: row.test_avg_latency_ms != null ? parseInt(row.test_avg_latency_ms, 10) : null,
              avg_tokens_per_second: row.test_avg_tokens_per_second != null ? parseFloat(row.test_avg_tokens_per_second) : null,
              latest_tested_at: row.test_latest_tested_at || null
            },
            models: [],
            models_loaded: false
          };
        })
      });
    }

    // 批量查询供应商标签并附加到 provider 对象
    try {
      const allProviderIds = teamsWithModels.flatMap(t => t.providers.map(p => p.provider_id));
      if (allProviderIds.length > 0) {
        const tagsResult = await pool.query(`
          SELECT pta.provider_id, pt.id, pt.name, pt.color
          FROM provider_tag_assignments pta
          JOIN provider_tags pt ON pta.tag_id = pt.id
          WHERE pta.provider_id = ANY($1)
        `, [allProviderIds]);
        const tagMap = {};
        for (const row of tagsResult.rows) {
          if (!tagMap[row.provider_id]) tagMap[row.provider_id] = [];
          tagMap[row.provider_id].push({ id: row.id, name: row.name, color: row.color });
        }
        for (const team of teamsWithModels) {
          for (const provider of team.providers) {
            provider.tags = tagMap[provider.provider_id] || [];
          }
        }
      }
    } catch (_) { /* 供应商标签表可能尚未创建 */ }

    // 聚合可用系列（供筛选下拉，无需展开供应商）
    let availableSeries = [];
    let totalModels = 0;
    try {
      const metaResult = await pool.query(`
        SELECT
          COUNT(*)::int AS total_models,
          ARRAY_REMOVE(ARRAY_AGG(DISTINCT m.series), NULL) AS series_list
        FROM team_models tm
        JOIN models m ON tm.model_id = m.id
        JOIN user_teams ut ON ut.team_id = tm.team_id
        WHERE ut.user_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE
          AND m.series IS NOT NULL AND m.series <> ''
      `, [userId]);
      const countOnly = await pool.query(`
        SELECT COUNT(*)::int AS total_models
        FROM team_models tm
        JOIN models m ON tm.model_id = m.id
        JOIN user_teams ut ON ut.team_id = tm.team_id
        WHERE ut.user_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE
      `, [userId]);
      totalModels = countOnly.rows[0]?.total_models || 0;
      const seriesRaw = metaResult.rows[0]?.series_list || [];
      availableSeries = (Array.isArray(seriesRaw) ? seriesRaw : [])
        .filter(s => s && String(s).trim())
        .map(s => String(s))
        .sort((a, b) => a.localeCompare(b));
    } catch (_) { /* 聚合失败不影响主体 */ }

    let starredModels = [];
    try {
      const starredResult = await pool.query(`
        SELECT m.id AS model_id, m.name, m.alias, m.provider, m.series, m.description,
               m.input_price_per_1k_tokens, m.output_price_per_1k_tokens, m.cached_output_price_per_1k_tokens,
               m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
               m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.created_by, m.enabled,
               m.billing_mode, m.model_multiplier, m.completion_multiplier,
               m.thinking_model_id, m.non_thinking_model_id,
               p.name AS provider_name, p.notes AS provider_notes, p.enabled AS provider_enabled,
               s.icon_url AS series_icon_url,
               COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS upstream_model_id,
               t.id AS team_id, t.name AS team_name, t.is_personal, t.is_default,
               mtr.ok AS test_ok, mtr.latency_ms AS test_latency_ms,
               mtr.tokens_per_second AS test_tokens_per_second,
               mtr.total_tokens AS test_total_tokens, mtr.error AS test_error,
               mtr.tested_at AS test_tested_at,
               (umh.model_id IS NOT NULL) AS is_hidden,
               ums.created_at AS starred_at
        FROM user_model_library_starred_models ums
        JOIN team_models tm ON tm.team_id = ums.team_id AND tm.model_id = ums.model_id AND tm.enabled = TRUE
        JOIN models m ON m.id = ums.model_id AND m.enabled = TRUE AND m.provider = ums.provider_id
        JOIN providers p ON p.id = ums.provider_id
        JOIN teams t ON t.id = ums.team_id
        JOIN user_teams ut ON ut.team_id = t.id AND ut.user_id = ums.user_id
        LEFT JOIN series s ON m.series = s.name
        LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
        LEFT JOIN user_model_library_hidden_models umh
          ON umh.user_id = ums.user_id AND umh.team_id = ums.team_id
         AND umh.provider_id = ums.provider_id AND umh.model_id = ums.model_id
        WHERE ums.user_id = $1
        ORDER BY ums.created_at DESC, m.name ASC
      `, [userId]);
      starredModels = starredResult.rows.map(row => ({
        model_id: row.model_id,
        name: row.name,
        alias: row.alias,
        series: row.series,
        description: row.description,
        input_price_per_1k_tokens: row.input_price_per_1k_tokens,
        output_price_per_1k_tokens: row.output_price_per_1k_tokens,
        cached_output_price_per_1k_tokens: row.cached_output_price_per_1k_tokens,
        reference_input_price_per_1k_tokens: row.reference_input_price_per_1k_tokens,
        reference_output_price_per_1k_tokens: row.reference_output_price_per_1k_tokens,
        rate_limit_rpm: row.rate_limit_rpm,
        rate_limit_tpm: row.rate_limit_tpm,
        icon_url: row.icon_url,
        series_icon_url: row.series_icon_url,
        created_by: row.created_by,
        enabled: row.enabled,
        billing_mode: row.billing_mode,
        model_multiplier: row.model_multiplier,
        completion_multiplier: row.completion_multiplier,
        thinking_model_id: row.thinking_model_id,
        non_thinking_model_id: row.non_thinking_model_id,
        upstream_model_id: row.upstream_model_id,
        provider_id: row.provider,
        provider_name: row.provider_name,
        provider_notes: row.provider_notes || '',
        provider_enabled: row.provider_enabled,
        team_id: row.team_id,
        team_name: row.team_name,
        is_personal: row.is_personal || false,
        is_default: row.is_default || false,
        is_hidden: !!row.is_hidden,
        is_starred: true,
        starred_at: row.starred_at,
        test_ok: row.test_ok,
        test_latency_ms: row.test_latency_ms,
        test_tokens_per_second: row.test_tokens_per_second,
        test_total_tokens: row.test_total_tokens,
        test_error: row.test_error,
        test_tested_at: row.test_tested_at
      }));
    } catch (e) {
      Logger.warn(`[获取模型库星标] 跳过: ${e.message}`);
    }

    res.json({
      teams: teamsWithModels,
      starred_models: starredModels,
      available_series: availableSeries,
      total_models: totalModels
    });
  } catch (error) {
    Logger.error('[获取模型库] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 全局搜索用户可见模型（避免前端为搜索展开全部供应商）
router.get('/model-library/search', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const page = Math.max(parseInt(req.query.page || '1', 10) || 1, 1);
    const requestedLimit = parseInt(req.query.limit || '30', 10) || 30;
    const limit = Math.min(Math.max(requestedLimit, 1), 50);
    const offset = (page - 1) * limit;
    const search = String(req.query.q || req.query.search || '').trim();
    const provider = String(req.query.provider || 'all');
    const series = String(req.query.series || 'all');
    const testFilter = String(req.query.test || 'all');
    const tagFilter = String(req.query.tag || 'all');
    const sort = String(req.query.sort || 'default');
    const includeHidden = req.query.include_hidden === '1' || req.query.include_hidden === 'true';

    const queryParams = [userId];
    const whereClauses = [
      'ut.user_id = $1',
      'tm.enabled = TRUE',
      'm.enabled = TRUE'
    ];

    if (!includeHidden) {
      whereClauses.push(`NOT EXISTS (
        SELECT 1 FROM user_model_library_hidden_models umh
        WHERE umh.user_id = $1 AND umh.team_id = tm.team_id
          AND umh.provider_id = m.provider AND umh.model_id = m.id
      )`);
      whereClauses.push(`NOT EXISTS (
        SELECT 1 FROM user_model_library_hidden_providers uhp
        WHERE uhp.user_id = $1 AND uhp.team_id = tm.team_id
          AND uhp.provider_id = m.provider
      )`);
    }

    if (search) {
      queryParams.push(`%${search}%`);
      const i = queryParams.length;
      whereClauses.push(`(
        m.name ILIKE $${i}
        OR COALESCE(m.description, '') ILIKE $${i}
        OR COALESCE(m.alias, '') ILIKE $${i}
        OR COALESCE(m.series, '') ILIKE $${i}
        OR COALESCE(m.upstream_model_id, '') ILIKE $${i}
        OR COALESCE(p.name, '') ILIKE $${i}
        OR COALESCE(t.name, '') ILIKE $${i}
      )`);
    }

    if (provider && provider !== 'all') {
      queryParams.push(provider);
      whereClauses.push(`p.name = $${queryParams.length}`);
    }

    if (series && series !== 'all') {
      queryParams.push(series);
      whereClauses.push(`m.series = $${queryParams.length}`);
    }

    if (testFilter === 'pass') {
      whereClauses.push('mtr.ok IS TRUE');
    } else if (testFilter === 'fail') {
      whereClauses.push('mtr.ok IS FALSE');
    } else if (testFilter === 'untested') {
      whereClauses.push('mtr.ok IS NULL');
    }

    if (tagFilter && tagFilter !== 'all') {
      const tagId = parseInt(String(tagFilter).replace(/^tag:/, ''), 10);
      if (Number.isInteger(tagId)) {
        queryParams.push(tagId);
        whereClauses.push(`EXISTS (
          SELECT 1 FROM provider_tag_assignments pta
          WHERE pta.provider_id = p.id AND pta.tag_id = $${queryParams.length}
        )`);
      }
    }

    const orderByMap = {
      default: 't.is_personal DESC, t.name ASC, p.name ASC, m.name ASC',
      price_asc: 'm.input_price_per_1k_tokens ASC NULLS LAST, m.name ASC',
      price_desc: 'm.input_price_per_1k_tokens DESC NULLS LAST, m.name ASC',
      name_asc: 'm.name ASC',
      name_desc: 'm.name DESC',
      test_latency_asc: 'CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC, mtr.latency_ms ASC NULLS LAST, m.name ASC',
      test_latency_desc: 'CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC, mtr.latency_ms DESC NULLS LAST, m.name ASC',
      test_tps_desc: 'CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC, mtr.tokens_per_second DESC NULLS LAST, m.name ASC'
    };
    const orderBy = orderByMap[sort] || orderByMap.default;
    const whereSql = whereClauses.join(' AND ');

    const countResult = await pool.query(`
      SELECT COUNT(*) AS total
      FROM team_models tm
      JOIN models m ON tm.model_id = m.id
      JOIN providers p ON m.provider = p.id
      JOIN teams t ON t.id = tm.team_id
      JOIN user_teams ut ON ut.team_id = t.id
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      WHERE ${whereSql}
    `, queryParams);

    const total = parseInt(countResult.rows[0]?.total, 10) || 0;
    const dataParams = [...queryParams, limit, offset];
    const limitParam = queryParams.length + 1;
    const offsetParam = queryParams.length + 2;

    const modelsResult = await pool.query(`
      SELECT m.id AS model_id, m.name, m.alias, m.provider, m.series, m.description,
             m.input_price_per_1k_tokens, m.output_price_per_1k_tokens, m.cached_output_price_per_1k_tokens,
             m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
             m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.created_by, m.enabled,
             m.billing_mode, m.model_multiplier, m.completion_multiplier,
             m.thinking_model_id, m.non_thinking_model_id,
             p.name AS provider_name, p.notes AS provider_notes, p.enabled AS provider_enabled,
             s.icon_url AS series_icon_url,
             COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS upstream_model_id,
             t.id AS team_id, t.name AS team_name, t.is_personal, t.is_default,
             mtr.ok AS test_ok, mtr.latency_ms AS test_latency_ms,
             mtr.tokens_per_second AS test_tokens_per_second,
             mtr.total_tokens AS test_total_tokens, mtr.error AS test_error,
             mtr.tested_at AS test_tested_at,
             (umh.model_id IS NOT NULL) AS is_hidden,
             (ums.model_id IS NOT NULL) AS is_starred
      FROM team_models tm
      JOIN models m ON tm.model_id = m.id
      JOIN providers p ON m.provider = p.id
      JOIN teams t ON t.id = tm.team_id
      JOIN user_teams ut ON ut.team_id = t.id
      LEFT JOIN series s ON m.series = s.name
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      LEFT JOIN user_model_library_hidden_models umh
        ON umh.user_id = $1
       AND umh.team_id = tm.team_id
       AND umh.provider_id = m.provider
       AND umh.model_id = m.id
      LEFT JOIN user_model_library_starred_models ums
        ON ums.user_id = $1
       AND ums.team_id = tm.team_id
       AND ums.provider_id = m.provider
       AND ums.model_id = m.id
      WHERE ${whereSql}
      ORDER BY ${orderBy}
      LIMIT $${limitParam} OFFSET $${offsetParam}
    `, dataParams);

    const models = modelsResult.rows.map(row => ({
      model_id: row.model_id,
      name: row.name,
      alias: row.alias,
      series: row.series,
      description: row.description,
      input_price_per_1k_tokens: row.input_price_per_1k_tokens,
      output_price_per_1k_tokens: row.output_price_per_1k_tokens,
      cached_output_price_per_1k_tokens: row.cached_output_price_per_1k_tokens,
      reference_input_price_per_1k_tokens: row.reference_input_price_per_1k_tokens,
      reference_output_price_per_1k_tokens: row.reference_output_price_per_1k_tokens,
      rate_limit_rpm: row.rate_limit_rpm,
      rate_limit_tpm: row.rate_limit_tpm,
      icon_url: row.icon_url,
      series_icon_url: row.series_icon_url,
      created_by: row.created_by,
      enabled: row.enabled,
      billing_mode: row.billing_mode,
      model_multiplier: row.model_multiplier,
      completion_multiplier: row.completion_multiplier,
      thinking_model_id: row.thinking_model_id,
      non_thinking_model_id: row.non_thinking_model_id,
      upstream_model_id: row.upstream_model_id,
      provider_id: row.provider,
      provider_name: row.provider_name,
      provider_notes: row.provider_notes || '',
      provider_enabled: row.provider_enabled,
      team_id: row.team_id,
      team_name: row.team_name,
      is_personal: row.is_personal || false,
      is_default: row.is_default || false,
      is_hidden: !!row.is_hidden,
      is_starred: !!row.is_starred,
      test_ok: row.test_ok,
      test_latency_ms: row.test_latency_ms,
      test_tokens_per_second: row.test_tokens_per_second,
      test_total_tokens: row.test_total_tokens,
      test_error: row.test_error,
      test_tested_at: row.test_tested_at
    }));

    res.json({
      models,
      pagination: {
        page,
        limit,
        total,
        total_pages: Math.ceil(total / limit) || 1,
        has_prev: page > 1,
        has_next: offset + models.length < total
      }
    });
  } catch (error) {
    Logger.error('[模型库全局搜索] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取供应商标签列表（所有登录用户可读）
router.get('/provider-tags', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name, color, sort_order FROM provider_tags ORDER BY sort_order ASC, id ASC');
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取供应商标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取指定 Team 下某个供应商的模型明细（按需加载，模型库展开供应商时调用）
router.get('/team/:teamId/provider/:providerId/models', requireAuth, async (req, res) => {
  try {
    const { teamId, providerId } = req.params;
    const userId = req.authUser.id;
    const page = Math.max(parseInt(req.query.page || '1', 10) || 1, 1);
    const requestedLimit = parseInt(req.query.limit || '50', 10) || 50;
    const limit = Math.min(Math.max(requestedLimit, 1), 50);
    const offset = (page - 1) * limit;
    const search = String(req.query.search || '').trim();
    const series = String(req.query.series || 'all');
    const testFilter = String(req.query.test || 'all');
    const sort = String(req.query.sort || 'default');
    // include_hidden=1 时包含已隐藏模型（用于“显示已隐藏”模式）
    const includeHidden = req.query.include_hidden === '1' || req.query.include_hidden === 'true';

    // 权限校验：用户必须属于该 Team
    const membership = await pool.query(
      'SELECT 1 FROM user_teams WHERE team_id = $1 AND user_id = $2',
      [teamId, userId]
    );
    if (membership.rows.length === 0) {
      return res.status(403).json({ error: '无权访问该 Team' });
    }

    const queryParams = [teamId, providerId, userId];
    const whereClauses = [
      'tm.team_id = $1',
      'm.provider = $2',
      'tm.enabled = TRUE',
      'm.enabled = TRUE'
    ];

    if (!includeHidden) {
      whereClauses.push(`NOT EXISTS (
        SELECT 1 FROM user_model_library_hidden_models umh
        WHERE umh.user_id = $3 AND umh.team_id = tm.team_id
          AND umh.provider_id = m.provider AND umh.model_id = m.id
      )`);
    }

    if (search) {
      queryParams.push(`%${search}%`);
      const paramIndex = queryParams.length;
      whereClauses.push(`(
        m.name ILIKE $${paramIndex}
        OR COALESCE(m.description, '') ILIKE $${paramIndex}
        OR COALESCE(m.alias, '') ILIKE $${paramIndex}
        OR COALESCE(m.series, '') ILIKE $${paramIndex}
        OR COALESCE(m.upstream_model_id, '') ILIKE $${paramIndex}
      )`);
    }

    if (series && series !== 'all') {
      queryParams.push(series);
      whereClauses.push(`m.series = $${queryParams.length}`);
    }

    if (testFilter === 'pass') {
      whereClauses.push('mtr.ok IS TRUE');
    } else if (testFilter === 'fail') {
      whereClauses.push('mtr.ok IS FALSE');
    } else if (testFilter === 'untested') {
      whereClauses.push('mtr.ok IS NULL');
    }

    const orderByMap = {
      default: '(umo.sort_order IS NULL) ASC, umo.sort_order ASC, m.name ASC',
      price_asc: 'm.input_price_per_1k_tokens ASC NULLS LAST, m.name ASC',
      price_desc: 'm.input_price_per_1k_tokens DESC NULLS LAST, m.name ASC',
      name_asc: 'm.name ASC',
      name_desc: 'm.name DESC',
      test_latency_asc: 'CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC, mtr.latency_ms ASC NULLS LAST, m.name ASC',
      test_latency_desc: 'CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC, mtr.latency_ms DESC NULLS LAST, m.name ASC',
      test_tps_desc: 'CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC, mtr.tokens_per_second DESC NULLS LAST, m.name ASC'
    };
    const orderBy = orderByMap[sort] || orderByMap.default;
    const whereSql = whereClauses.join(' AND ');

    const countResult = await pool.query(`
      SELECT COUNT(*) AS total
      FROM team_models tm
      JOIN models m ON tm.model_id = m.id
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      WHERE ${whereSql}
    `, queryParams);

    const total = parseInt(countResult.rows[0]?.total, 10) || 0;

    const dataParams = [...queryParams, limit, offset];
    const limitParam = queryParams.length + 1;
    const offsetParam = queryParams.length + 2;
    const modelsResult = await pool.query(`
      SELECT m.id AS model_id, m.name, m.alias, m.provider, m.series, m.description,
             m.input_price_per_1k_tokens, m.output_price_per_1k_tokens, m.cached_output_price_per_1k_tokens,
             m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
             m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.created_by, m.enabled,
             m.billing_mode, m.model_multiplier, m.completion_multiplier,
             m.thinking_model_id, m.non_thinking_model_id,
             p.name AS provider_name, p.notes AS provider_notes, p.enabled AS provider_enabled,
             s.icon_url AS series_icon_url,
             COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS upstream_model_id,
             mtr.ok AS test_ok, mtr.latency_ms AS test_latency_ms,
             mtr.tokens_per_second AS test_tokens_per_second,
             mtr.total_tokens AS test_total_tokens, mtr.error AS test_error,
             mtr.tested_at AS test_tested_at,
             umo.sort_order AS custom_sort_order,
             (umh.model_id IS NOT NULL) AS is_hidden,
             (ums.model_id IS NOT NULL) AS is_starred
      FROM team_models tm
      JOIN models m ON tm.model_id = m.id
      JOIN providers p ON m.provider = p.id
      LEFT JOIN series s ON m.series = s.name
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      LEFT JOIN user_model_library_model_orders umo
        ON umo.user_id = $3
       AND umo.team_id = tm.team_id
       AND umo.provider_id = m.provider
       AND umo.model_id = m.id
      LEFT JOIN user_model_library_hidden_models umh
        ON umh.user_id = $3
       AND umh.team_id = tm.team_id
       AND umh.provider_id = m.provider
       AND umh.model_id = m.id
      LEFT JOIN user_model_library_starred_models ums
        ON ums.user_id = $3
       AND ums.team_id = tm.team_id
       AND ums.provider_id = m.provider
       AND ums.model_id = m.id
      WHERE ${whereSql}
      ORDER BY ${orderBy}
      LIMIT $${limitParam} OFFSET $${offsetParam}
    `, dataParams);

    const models = modelsResult.rows.map(row => ({
      model_id: row.model_id,
      name: row.name,
      alias: row.alias,
      series: row.series,
      description: row.description,
      input_price_per_1k_tokens: row.input_price_per_1k_tokens,
      output_price_per_1k_tokens: row.output_price_per_1k_tokens,
      cached_output_price_per_1k_tokens: row.cached_output_price_per_1k_tokens,
      reference_input_price_per_1k_tokens: row.reference_input_price_per_1k_tokens,
      reference_output_price_per_1k_tokens: row.reference_output_price_per_1k_tokens,
      rate_limit_rpm: row.rate_limit_rpm,
      rate_limit_tpm: row.rate_limit_tpm,
      icon_url: row.icon_url,
      series_icon_url: row.series_icon_url,
      created_by: row.created_by,
      enabled: row.enabled,
      billing_mode: row.billing_mode,
      model_multiplier: row.model_multiplier,
      completion_multiplier: row.completion_multiplier,
      thinking_model_id: row.thinking_model_id,
      non_thinking_model_id: row.non_thinking_model_id,
      upstream_model_id: row.upstream_model_id,
      provider_id: row.provider,
      provider_name: row.provider_name,
      custom_order: row.custom_sort_order != null,
      is_hidden: !!row.is_hidden,
      is_starred: !!row.is_starred,
      test_ok: row.test_ok,
      test_latency_ms: row.test_latency_ms,
      test_tokens_per_second: row.test_tokens_per_second,
      test_total_tokens: row.test_total_tokens,
      test_error: row.test_error,
      test_tested_at: row.test_tested_at
    }));

    res.json({
      team_id: teamId,
      provider_id: providerId,
      provider_name: modelsResult.rows[0]?.provider_name || '',
      models,
      pagination: {
        page,
        limit,
        total,
        total_pages: Math.ceil(total / limit) || 1,
        has_prev: page > 1,
        has_next: offset + models.length < total
      }
    });
  } catch (error) {
    Logger.error('[获取供应商模型明细] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 保存模型库自定义排序
router.put('/model-library/order', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { scope, teamId, providerId, orderedIds } = req.body || {};

  if (!['team', 'provider', 'model'].includes(scope)) {
    return res.status(400).json({ error: '无效的排序范围' });
  }
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    return res.status(400).json({ error: '请提供 orderedIds 数组' });
  }
  if (hasDuplicateIds(orderedIds)) {
    return res.status(400).json({ error: 'orderedIds 不能包含重复项' });
  }

  try {
    let normalizedIds = orderedIds;
    let allowed = false;

    if (scope === 'team') {
      normalizedIds = orderedIds.map(id => parseInt(id, 10)).filter(id => Number.isInteger(id));
      if (normalizedIds.length !== orderedIds.length) {
        return res.status(400).json({ error: 'Team ID 无效' });
      }
      const access = await pool.query(
        'SELECT team_id FROM user_teams WHERE user_id = $1 AND team_id = ANY($2::INT[])',
        [userId, normalizedIds]
      );
      allowed = access.rows.length === normalizedIds.length;
    } else if (scope === 'provider') {
      if (!teamId) return res.status(400).json({ error: '请提供 teamId' });
      normalizedIds = orderedIds.map(id => String(id));
      allowed = await validateProviderOrder(userId, teamId, normalizedIds);
    } else if (scope === 'model') {
      if (!teamId || !providerId) return res.status(400).json({ error: '请提供 teamId 和 providerId' });
      normalizedIds = orderedIds.map(id => String(id));
      allowed = await validateModelOrder(userId, teamId, providerId, normalizedIds);
    }

    if (!allowed) {
      return res.status(403).json({ error: '无权调整该排序或包含无效项目' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await replaceLibraryOrder(client, userId, scope, {
        teamId,
        providerId,
        orderedIds: normalizedIds
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    res.json({ success: true });
  } catch (error) {
    Logger.error('[保存模型库排序] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * 一键按模型测试结果写入自定义排序
 * sort: test_latency_asc | test_latency_desc | test_tps_desc
 * 会更新：各 Team 内供应商顺序 + 各供应商内模型顺序
 */
router.put('/model-library/order/by-test', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const sort = String((req.body && req.body.sort) || 'test_latency_asc');
  const allowedSorts = new Set(['test_latency_asc', 'test_latency_desc', 'test_tps_desc']);
  if (!allowedSorts.has(sort)) {
    return res.status(400).json({ error: '无效的测试排序方式' });
  }

  const modelOrderByMap = {
    test_latency_asc: `CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC,
                       CASE WHEN mtr.ok IS TRUE THEN mtr.latency_ms ELSE NULL END ASC NULLS LAST,
                       m.name ASC`,
    test_latency_desc: `CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC,
                        CASE WHEN mtr.ok IS TRUE THEN mtr.latency_ms ELSE NULL END DESC NULLS LAST,
                        m.name ASC`,
    test_tps_desc: `CASE WHEN mtr.ok IS TRUE THEN 0 ELSE 1 END ASC,
                    CASE WHEN mtr.ok IS TRUE THEN mtr.tokens_per_second ELSE NULL END DESC NULLS LAST,
                    m.name ASC`
  };
  const modelOrderBy = modelOrderByMap[sort];

  try {
    const teamsResult = await pool.query(
      'SELECT team_id FROM user_teams WHERE user_id = $1',
      [userId]
    );
    const teamIds = teamsResult.rows.map(r => r.team_id);
    if (teamIds.length === 0) {
      return res.json({ success: true, teams: 0, providers: 0, models: 0 });
    }

    const client = await pool.connect();
    let providerCount = 0;
    let modelCount = 0;
    try {
      await client.query('BEGIN');

      for (const teamId of teamIds) {
        // 供应商：按测试聚合指标排序（有通过结果优先，未测/失败靠后）
        const providersResult = await client.query(`
          SELECT p.id AS provider_id,
                 p.name AS provider_name,
                 COUNT(mtr.model_id) FILTER (WHERE mtr.ok IS TRUE) AS success_count,
                 MIN(mtr.latency_ms) FILTER (WHERE mtr.ok IS TRUE AND mtr.latency_ms IS NOT NULL) AS best_latency_ms,
                 MAX(mtr.tokens_per_second) FILTER (WHERE mtr.ok IS TRUE AND mtr.tokens_per_second IS NOT NULL) AS best_tps
          FROM team_models tm
          JOIN models m ON tm.model_id = m.id
          JOIN providers p ON m.provider = p.id
          LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
          WHERE tm.team_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE
          GROUP BY p.id, p.name
        `, [teamId]);

        const providerRows = [...providersResult.rows].sort((a, b) => {
          const aOk = Number(a.success_count) > 0;
          const bOk = Number(b.success_count) > 0;
          if (aOk !== bOk) return aOk ? -1 : 1;
          if (!aOk && !bOk) {
            return String(a.provider_name || '').localeCompare(String(b.provider_name || ''));
          }
          if (sort === 'test_tps_desc') {
            const aTps = a.best_tps != null ? Number(a.best_tps) : -Infinity;
            const bTps = b.best_tps != null ? Number(b.best_tps) : -Infinity;
            if (aTps !== bTps) return bTps - aTps;
          } else {
            const aLat = a.best_latency_ms != null ? Number(a.best_latency_ms) : Infinity;
            const bLat = b.best_latency_ms != null ? Number(b.best_latency_ms) : Infinity;
            if (aLat !== bLat) {
              return sort === 'test_latency_desc' ? bLat - aLat : aLat - bLat;
            }
          }
          return String(a.provider_name || '').localeCompare(String(b.provider_name || ''));
        });

        const providerIds = providerRows.map(r => r.provider_id);
        if (providerIds.length > 0) {
          await replaceLibraryOrder(client, userId, 'provider', {
            teamId,
            orderedIds: providerIds
          });
          providerCount += providerIds.length;
        }

        for (const providerId of providerIds) {
          const modelsResult = await client.query(`
            SELECT m.id AS model_id
            FROM team_models tm
            JOIN models m ON tm.model_id = m.id
            LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
            WHERE tm.team_id = $1 AND m.provider = $2
              AND tm.enabled = TRUE AND m.enabled = TRUE
            ORDER BY ${modelOrderBy}
          `, [teamId, providerId]);

          const modelIds = modelsResult.rows.map(r => r.model_id);
          if (modelIds.length > 0) {
            await replaceLibraryOrder(client, userId, 'model', {
              teamId,
              providerId,
              orderedIds: modelIds
            });
            modelCount += modelIds.length;
          }
        }
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    res.json({
      success: true,
      sort,
      teams: teamIds.length,
      providers: providerCount,
      models: modelCount
    });
  } catch (error) {
    Logger.error('[按测试结果排序模型库] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 重置模型库自定义排序
router.delete('/model-library/order', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { scope = 'all', teamId, providerId } = req.query || {};

  if (!['all', 'team', 'provider', 'model'].includes(scope)) {
    return res.status(400).json({ error: '无效的排序范围' });
  }

  try {
    if ((scope === 'provider' || scope === 'model') && !teamId) {
      return res.status(400).json({ error: '请提供 teamId' });
    }
    if (scope === 'model' && !providerId) {
      return res.status(400).json({ error: '请提供 providerId' });
    }
    if ((scope === 'provider' || scope === 'model') && !await ensureUserTeamAccess(userId, teamId)) {
      return res.status(403).json({ error: '无权访问该 Team' });
    }

    if (scope === 'all') {
      await pool.query('DELETE FROM user_model_library_team_orders WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM user_model_library_provider_orders WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM user_model_library_model_orders WHERE user_id = $1', [userId]);
    } else if (scope === 'team') {
      await pool.query('DELETE FROM user_model_library_team_orders WHERE user_id = $1', [userId]);
    } else if (scope === 'provider') {
      await pool.query('DELETE FROM user_model_library_provider_orders WHERE user_id = $1 AND team_id = $2', [userId, teamId]);
    } else if (scope === 'model') {
      await pool.query(
        'DELETE FROM user_model_library_model_orders WHERE user_id = $1 AND team_id = $2 AND provider_id = $3',
        [userId, teamId, providerId]
      );
    }

    res.json({ success: true });
  } catch (error) {
    Logger.error('[重置模型库排序] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 设置/取消模型库隐藏（供应商或模型）
router.put('/model-library/hidden', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { scope, teamId, providerId, modelId, hidden } = req.body || {};

  if (!['provider', 'model'].includes(scope)) {
    return res.status(400).json({ error: '无效的隐藏范围，仅支持 provider / model' });
  }
  if (teamId == null || teamId === '' || !providerId) {
    return res.status(400).json({ error: '请提供 teamId 和 providerId' });
  }
  if (scope === 'model' && !modelId) {
    return res.status(400).json({ error: '请提供 modelId' });
  }
  if (typeof hidden !== 'boolean') {
    return res.status(400).json({ error: '请提供 hidden 布尔值' });
  }

  try {
    const teamIdNum = parseInt(teamId, 10);
    if (!Number.isInteger(teamIdNum)) {
      return res.status(400).json({ error: 'Team ID 无效' });
    }
    const providerIdStr = String(providerId);
    const modelIdStr = modelId != null ? String(modelId) : null;

    if (scope === 'provider') {
      const allowed = await validateLibraryProviderAccess(userId, teamIdNum, providerIdStr);
      if (!allowed) return res.status(403).json({ error: '无权操作该供应商' });

      if (hidden) {
        await pool.query(`
          INSERT INTO user_model_library_hidden_providers (user_id, team_id, provider_id, created_at)
          VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
          ON CONFLICT (user_id, team_id, provider_id) DO NOTHING
        `, [userId, teamIdNum, providerIdStr]);
      } else {
        await pool.query(
          'DELETE FROM user_model_library_hidden_providers WHERE user_id = $1 AND team_id = $2 AND provider_id = $3',
          [userId, teamIdNum, providerIdStr]
        );
      }
    } else {
      const allowed = await validateLibraryModelAccess(userId, teamIdNum, providerIdStr, modelIdStr);
      if (!allowed) return res.status(403).json({ error: '无权操作该模型' });

      if (hidden) {
        await pool.query(`
          INSERT INTO user_model_library_hidden_models (user_id, team_id, provider_id, model_id, created_at)
          VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
          ON CONFLICT (user_id, team_id, provider_id, model_id) DO NOTHING
        `, [userId, teamIdNum, providerIdStr, modelIdStr]);
      } else {
        await pool.query(
          'DELETE FROM user_model_library_hidden_models WHERE user_id = $1 AND team_id = $2 AND provider_id = $3 AND model_id = $4',
          [userId, teamIdNum, providerIdStr, modelIdStr]
        );
      }
    }

    res.json({ success: true, scope, teamId: teamIdNum, providerId: providerIdStr, modelId: modelIdStr, hidden });
  } catch (error) {
    Logger.error('[设置模型库隐藏] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 清除模型库隐藏偏好
router.delete('/model-library/hidden', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { scope = 'all', teamId, providerId } = req.query || {};

  if (!['all', 'provider', 'model'].includes(scope)) {
    return res.status(400).json({ error: '无效的范围' });
  }

  try {
    if (scope === 'all') {
      await pool.query('DELETE FROM user_model_library_hidden_providers WHERE user_id = $1', [userId]);
      await pool.query('DELETE FROM user_model_library_hidden_models WHERE user_id = $1', [userId]);
    } else if (scope === 'provider') {
      if (teamId) {
        await pool.query(
          'DELETE FROM user_model_library_hidden_providers WHERE user_id = $1 AND team_id = $2',
          [userId, parseInt(teamId, 10)]
        );
      } else {
        await pool.query('DELETE FROM user_model_library_hidden_providers WHERE user_id = $1', [userId]);
      }
    } else if (scope === 'model') {
      if (teamId && providerId) {
        await pool.query(
          'DELETE FROM user_model_library_hidden_models WHERE user_id = $1 AND team_id = $2 AND provider_id = $3',
          [userId, parseInt(teamId, 10), String(providerId)]
        );
      } else if (teamId) {
        await pool.query(
          'DELETE FROM user_model_library_hidden_models WHERE user_id = $1 AND team_id = $2',
          [userId, parseInt(teamId, 10)]
        );
      } else {
        await pool.query('DELETE FROM user_model_library_hidden_models WHERE user_id = $1', [userId]);
      }
    }

    res.json({ success: true });
  } catch (error) {
    Logger.error('[清除模型库隐藏] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 设置/取消模型库星标
router.put('/model-library/star', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const { teamId, providerId, modelId, starred } = req.body || {};

  if (teamId == null || teamId === '' || !providerId || !modelId) {
    return res.status(400).json({ error: '请提供 teamId、providerId 和 modelId' });
  }
  if (typeof starred !== 'boolean') {
    return res.status(400).json({ error: '请提供 starred 布尔值' });
  }

  try {
    const teamIdNum = parseInt(teamId, 10);
    if (!Number.isInteger(teamIdNum)) {
      return res.status(400).json({ error: 'Team ID 无效' });
    }
    const providerIdStr = String(providerId);
    const modelIdStr = String(modelId);

    const allowed = await validateLibraryModelAccess(userId, teamIdNum, providerIdStr, modelIdStr);
    if (!allowed) return res.status(403).json({ error: '无权操作该模型' });

    if (starred) {
      await pool.query(`
        INSERT INTO user_model_library_starred_models (user_id, team_id, provider_id, model_id, created_at)
        VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
        ON CONFLICT (user_id, team_id, provider_id, model_id) DO NOTHING
      `, [userId, teamIdNum, providerIdStr, modelIdStr]);
    } else {
      await pool.query(
        'DELETE FROM user_model_library_starred_models WHERE user_id = $1 AND team_id = $2 AND provider_id = $3 AND model_id = $4',
        [userId, teamIdNum, providerIdStr, modelIdStr]
      );
    }

    res.json({ success: true, teamId: teamIdNum, providerId: providerIdStr, modelId: modelIdStr, starred });
  } catch (error) {
    Logger.error('[设置模型库星标] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单个模型信息（模型库按需加载场景下，编辑/发布未展开加载的模型时调用）
router.get('/models/:id/info', requireAuth, async (req, res) => {
  try {
    const modelId = req.params.id;
    const userId = req.authUser.id;

    // 权限校验：该模型必须属于用户所在某个 Team 的供应商，且 team_models 关联启用
    const accessResult = await pool.query(`
      SELECT 1
      FROM team_models tm
      JOIN user_teams ut ON ut.team_id = tm.team_id
      JOIN models m ON m.id = tm.model_id
      WHERE tm.model_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE AND ut.user_id = $2
      LIMIT 1
    `, [modelId, userId]);
    if (accessResult.rows.length === 0) {
      return res.status(403).json({ error: '无权访问该模型' });
    }

    const result = await pool.query(`
      SELECT m.id AS model_id, m.name, m.alias, m.provider, m.series, m.description,
             m.input_price_per_1k_tokens, m.output_price_per_1k_tokens, m.cached_output_price_per_1k_tokens,
             m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
             m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.created_by, m.enabled,
             m.billing_mode, m.model_multiplier, m.completion_multiplier,
             m.thinking_model_id, m.non_thinking_model_id,
             p.name AS provider_name, p.notes AS provider_notes, p.enabled AS provider_enabled,
             s.icon_url AS series_icon_url,
             COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS upstream_model_id,
             mtr.ok AS test_ok, mtr.latency_ms AS test_latency_ms,
             mtr.tokens_per_second AS test_tokens_per_second,
             mtr.total_tokens AS test_total_tokens, mtr.error AS test_error,
             mtr.tested_at AS test_tested_at
      FROM models m
      JOIN providers p ON m.provider = p.id
      LEFT JOIN series s ON m.series = s.name
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      WHERE m.id = $1
    `, [modelId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: '模型不存在' });
    }

    const row = result.rows[0];
    res.json({
      model_id: row.model_id,
      name: row.name,
      alias: row.alias,
      series: row.series,
      description: row.description,
      input_price_per_1k_tokens: row.input_price_per_1k_tokens,
      output_price_per_1k_tokens: row.output_price_per_1k_tokens,
      cached_output_price_per_1k_tokens: row.cached_output_price_per_1k_tokens,
      reference_input_price_per_1k_tokens: row.reference_input_price_per_1k_tokens,
      reference_output_price_per_1k_tokens: row.reference_output_price_per_1k_tokens,
      rate_limit_rpm: row.rate_limit_rpm,
      rate_limit_tpm: row.rate_limit_tpm,
      icon_url: row.icon_url,
      series_icon_url: row.series_icon_url,
      created_by: row.created_by,
      enabled: row.enabled,
      billing_mode: row.billing_mode,
      model_multiplier: row.model_multiplier,
      completion_multiplier: row.completion_multiplier,
      thinking_model_id: row.thinking_model_id,
      non_thinking_model_id: row.non_thinking_model_id,
      upstream_model_id: row.upstream_model_id,
      provider_id: row.provider,
      provider_name: row.provider_name,
      test_ok: row.test_ok,
      test_latency_ms: row.test_latency_ms,
      test_tokens_per_second: row.test_tokens_per_second,
      test_total_tokens: row.test_total_tokens,
      test_error: row.test_error,
      test_tested_at: row.test_tested_at
    });
  } catch (error) {
    Logger.error('[获取模型信息] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
