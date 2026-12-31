const express = require('express');
const { pool } = require('../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../middleware/auth');
const { requireTeamEdition, loadPersistedEdition } = require('../utils/instance-edition');
const { attachBenchmarkRankings, normalizeExternalRankings } = require('../utils/benchmark-rankings');
const { attachModelSeriesIcons } = require('../utils/model-series');
const { getActiveMultiplierRule } = require('../utils/provider-multiplier-rules');
const Logger = require('../logger');
const router = express.Router();
const teamEdition = requireTeamEdition(() => loadPersistedEdition(pool));

function parseQuery(query) {
  const text = (key, fallback = '') => {
    if (query[key] === undefined) return fallback;
    if (typeof query[key] !== 'string') throw new Error(`${key} 必须是字符串`);
    return query[key].trim();
  };
  const boolean = key => {
    const value = text(key);
    if (!value) return null;
    if (!['true', 'false'].includes(value)) throw new Error(`${key} 必须是 true 或 false`);
    return value === 'true';
  };
  const integer = (key, fallback, max) => {
    const value = text(key, String(fallback));
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) {
      throw new Error(`${key} 超出有效范围`);
    }
    return Number(value);
  };
  const options = {
    view: text('view', 'providers'), teamId: text('teamId'), q: text('q'),
    provider: text('provider'), gateway: text('gateway'), series: text('series'), tag: text('tag'),
    format: text('format'), free: boolean('free'),
    test: text('test'), systemEnabled: boolean('systemEnabled'), teamEnabled: boolean('teamEnabled'),
    sort: text('sort', 'name'), page: integer('page', 1, 1000000), limit: integer('limit', 50, 200),
  };
  if (!['providers', 'models'].includes(options.view)) throw new Error('view 必须是 providers 或 models');
  if (!['name', 'name_desc', 'newest', 'test_latency', 'test_speed', 'price_asc', 'price_desc'].includes(options.sort)) throw new Error('sort 无效');
  if (!['', 'pass', 'fail', 'untested'].includes(options.test)) throw new Error('test 无效');
  if (options.teamId && (!/^[1-9]\d*$/.test(options.teamId) || Number(options.teamId) > 2147483647)) throw new Error('teamId 无效');
  if (options.teamEnabled !== null && !options.teamId) throw new Error('teamEnabled 需要 teamId');
  if (options.tag && (!/^[1-9]\d*$/.test(options.tag) || Number(options.tag) > 2147483647)) throw new Error('tag 必须是标签 ID');
  return options;
}

function buildLibraryQuery(options) {
  const params = [];
  const bind = value => { params.push(value); return `$${params.length}`; };
  const team = bind(options.teamId || null);
  const providerWhere = options.teamId ? ['p.created_by IS NULL'] : [];
  if (options.provider) providerWhere.push(`p.id = ${bind(options.provider)}`);
  if (options.gateway) providerWhere.push(`p.gateway_id = ${bind(options.gateway)}`);
  if (options.format) providerWhere.push(`LOWER(COALESCE(p.format, '')) = LOWER(${bind(options.format)})`);
  if (options.tag) providerWhere.push(`EXISTS (SELECT 1 FROM provider_tag_assignments pa WHERE pa.provider_id = p.id AND pa.tag_id = ${bind(options.tag)})`);
  const modelWhere = [];
  let searchParam;
  if (options.q) {
    const q = searchParam = bind(`%${options.q.replace(/[\\%_]/g, '\\$&')}%`);
    modelWhere.push(`(p.name ILIKE ${q} OR m.id ILIKE ${q} OR m.name ILIKE ${q} OR m.upstream_model_id ILIKE ${q} OR m.alias ILIKE ${q} OR m.series ILIKE ${q} OR m.description ILIKE ${q})`);
  }
  if (options.series) modelWhere.push(`LOWER(TRIM(m.series)) = LOWER(TRIM(${bind(options.series)}))`);
  if (options.free === true) modelWhere.push('(COALESCE(m.input_price_per_1k_tokens, 0) = 0 AND COALESCE(m.output_price_per_1k_tokens, 0) = 0)');
  else if (options.free === false) modelWhere.push('(COALESCE(m.input_price_per_1k_tokens, 0) > 0 OR COALESCE(m.output_price_per_1k_tokens, 0) > 0)');
  if (options.systemEnabled !== null) modelWhere.push(`m.enabled = ${bind(options.systemEnabled)}`);
  if (options.teamEnabled !== null) modelWhere.push(`COALESCE(tm.enabled, FALSE) = ${bind(options.teamEnabled)}`);
  if (options.test) modelWhere.push(`mtr.ok IS ${options.test === 'pass' ? 'TRUE' : options.test === 'fail' ? 'FALSE' : 'NULL'}`);
  const cte = `WITH visible_providers AS (
    SELECT p.id, p.name, p.base_url, p.format, p.enabled AS provider_enabled, p.created_at,
           p.multiplier_rules,
           p.gateway_id, p.gateway_provider_key, p.gateway_kind,
           g.name AS gateway_name, g.type AS gateway_type,
           COALESCE((SELECT jsonb_agg(jsonb_build_object('id', pt.id, 'name', pt.name, 'color', pt.color) ORDER BY pt.sort_order, pt.id)
             FROM provider_tag_assignments pa JOIN provider_tags pt ON pt.id = pa.tag_id
             WHERE pa.provider_id = p.id), '[]'::jsonb) AS tags
    FROM providers p LEFT JOIN gateways g ON g.id = p.gateway_id ${providerWhere.length ? `WHERE ${providerWhere.join(' AND ')}` : ''}
  ), filtered_models AS (
    SELECT m.id AS model_id, m.name, m.provider AS provider_id, p.name AS provider_name,
           p.base_url AS provider_base_url,
           p.multiplier_rules AS provider_multiplier_rules,
           m.upstream_model_id, m.alias, COALESCE(s.name, TRIM(m.series)) AS series, m.description,
           m.icon_url, s.icon_url AS series_icon_url,
           m.input_price_per_1k_tokens, m.output_price_per_1k_tokens, m.billing_mode, m.model_multiplier,
           m.rate_limit_rpm, m.rate_limit_tpm,
           COALESCE(m.enabled AND p.provider_enabled AND (${team}::int IS NULL OR tm.enabled), FALSE) AS effective_available,
           m.created_at, m.enabled AS system_enabled, p.provider_enabled,
           CASE WHEN ${team}::int IS NULL THEN NULL ELSE COALESCE(tm.enabled, FALSE) END AS team_enabled,
           mtr.ok AS test_ok, mtr.latency_ms AS test_latency_ms,
           mtr.tokens_per_second AS test_tokens_per_second, mtr.error AS test_error, mtr.tested_at AS test_tested_at
    FROM models m JOIN visible_providers p ON p.id = m.provider
    LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
    LEFT JOIN team_models tm ON tm.model_id = m.id AND tm.team_id = ${team}::int
    LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
    ${modelWhere.length ? `WHERE ${modelWhere.join(' AND ')}` : ''}
  ), provider_stats AS (
    SELECT p.id, p.name, p.base_url, p.format, p.tags, p.provider_enabled, p.created_at,
           p.gateway_id, p.gateway_provider_key, p.gateway_kind, p.gateway_name, p.gateway_type,
           COUNT(m.model_id)::int AS model_count,
           COUNT(m.model_id) FILTER (WHERE m.system_enabled)::int AS system_enabled_count,
           CASE WHEN ${team}::int IS NULL THEN NULL ELSE COUNT(m.model_id) FILTER (WHERE m.team_enabled)::int END AS team_enabled_count,
           COUNT(m.model_id) FILTER (WHERE m.system_enabled AND m.provider_enabled AND (${team}::int IS NULL OR m.team_enabled))::int AS available_count,
           COUNT(m.model_id) FILTER (WHERE m.test_ok IS TRUE)::int AS test_pass_count,
           COUNT(m.model_id) FILTER (WHERE m.test_ok IS FALSE)::int AS test_fail_count,
           COUNT(m.model_id) FILTER (WHERE m.test_ok IS NULL)::int AS test_untested_count
    FROM visible_providers p LEFT JOIN filtered_models m ON m.provider_id = p.id
    GROUP BY p.id, p.name, p.base_url, p.format, p.tags, p.provider_enabled, p.created_at,
             p.gateway_id, p.gateway_provider_key, p.gateway_kind, p.gateway_name, p.gateway_type
    ${modelWhere.length ? `HAVING COUNT(m.model_id) > 0${searchParam && !options.series && options.systemEnabled === null && options.teamEnabled === null && !options.test
      ? ` OR (p.name ILIKE ${searchParam} AND NOT EXISTS (SELECT 1 FROM models all_models WHERE all_models.provider = p.id))` : ''}` : ''}
  )`;
  return { cte, params };
}

router.get('/model-library', requireAuth, requireProviderManager, async (req, res, next) => {
  let options;
  try { options = parseQuery(req.query); } catch (error) { return res.status(400).json({ error: error.message }); }
  req.modelLibraryOptions = options;
  if (!options.teamId) return next();
  return teamEdition(req, res, () => requireAdmin(req, res, next));
}, async (req, res) => {
  const options = req.modelLibraryOptions;
  try {
    if (options.teamId) {
      const team = await pool.query('SELECT id, name FROM teams WHERE id = $1', [options.teamId]);
      if (!team.rows.length) return res.status(404).json({ error: 'Team 不存在' });
    }
    const { cte, params } = buildLibraryQuery(options);
    const providers = await pool.query(`${cte} SELECT * FROM provider_stats ORDER BY name, id`, params);
    const counts = await pool.query(`${cte} SELECT COUNT(*)::int AS model_count,
      COUNT(*) FILTER (WHERE system_enabled)::int AS system_enabled_count,
      CASE WHEN $1::int IS NULL THEN NULL ELSE COUNT(*) FILTER (WHERE team_enabled)::int END AS team_enabled_count,
      COUNT(*) FILTER (WHERE system_enabled AND provider_enabled AND ($1::int IS NULL OR team_enabled))::int AS available_count FROM filtered_models`, params);
    const modelSort = { name: 'provider_name, name, model_id', name_desc: 'provider_name DESC, name DESC, model_id', newest: 'created_at DESC NULLS LAST, model_id', test_latency: 'CASE WHEN test_ok IS TRUE THEN 0 ELSE 1 END ASC, test_latency_ms ASC NULLS LAST, model_id', test_speed: 'CASE WHEN test_ok IS TRUE THEN 0 ELSE 1 END ASC, test_tokens_per_second DESC NULLS LAST, model_id', price_asc: 'input_price_per_1k_tokens ASC NULLS LAST, output_price_per_1k_tokens ASC NULLS LAST, model_id', price_desc: 'input_price_per_1k_tokens DESC NULLS LAST, output_price_per_1k_tokens DESC NULLS LAST, model_id' };
    let items;
    let total;
    if (options.view === 'models') {
      items = await pool.query(`${cte} SELECT * FROM filtered_models ORDER BY ${modelSort[options.sort]} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, options.limit, (options.page - 1) * options.limit]);
      for (const row of items.rows) {
        const active = row.billing_mode === 'fixed' ? null : getActiveMultiplierRule({ multiplier_rules: row.provider_multiplier_rules });
        const factor = active ? active.factor : 1;
        const base = row.model_multiplier == null || row.model_multiplier === '' ? 1 : Number(row.model_multiplier);
        row.expected_multiplier = Math.round(base * factor * 1e6) / 1e6;
        row.provider_multiplier_factor = factor;
        row.provider_multiplier_rule = active ? { factor: active.factor, start_date: active.start_date, end_date: active.end_date, note: active.note } : null;
        delete row.provider_multiplier_rules;
      }
      await attachBenchmarkRankings(pool, items.rows);
      await attachModelSeriesIcons(pool, items.rows);
    } else {
      // 同一网关的子供应商必须在同一页返回，前端按网关分组时才不会只显示当前页切到的几个
      const unitKeySql = `COALESCE(gateway_id::text, 'provider:' || id::text)`;
      const unitsCte = `${cte}, directory_units AS (
        SELECT ${unitKeySql} AS unit_key, MIN(COALESCE(gateway_name, name)) AS unit_name, MAX(created_at) AS unit_created_at
        FROM provider_stats GROUP BY ${unitKeySql}
      )`;
      const unitOrder = { name: 'unit_name, unit_key', name_desc: 'unit_name DESC, unit_key', newest: 'unit_created_at DESC NULLS LAST, unit_key' }[options.sort] || 'unit_name, unit_key';
      const unitCount = await pool.query(`${unitsCte} SELECT COUNT(*)::int AS total_units FROM directory_units`, params);
      total = Number(unitCount.rows[0]?.total_units || 0);
      const unitPage = total > 0
        ? await pool.query(
            `${unitsCte} SELECT unit_key FROM directory_units ORDER BY ${unitOrder} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, options.limit, (options.page - 1) * options.limit]
          )
        : { rows: [] };
      const unitKeys = unitPage.rows.map(row => row.unit_key);
      items = unitKeys.length
        ? await pool.query(
            `${cte} SELECT * FROM provider_stats WHERE ${unitKeySql} = ANY($${params.length + 1}::text[])
             ORDER BY array_position($${params.length + 1}::text[], ${unitKeySql}), name, id`,
            [...params, unitKeys]
          )
        : { rows: [] };
    }
    const seriesQuery = buildLibraryQuery({ ...options, series: '' });
    const series = await pool.query(`${seriesQuery.cte} SELECT DISTINCT series, series_icon_url FROM filtered_models WHERE COALESCE(series, '') <> '' ORDER BY series`, seriesQuery.params);
    const optionsQuery = buildLibraryQuery({
      view: 'providers', teamId: options.teamId, q: '', provider: '', series: '', tag: '',
      format: '', free: null, test: '', systemEnabled: null, teamEnabled: null, sort: 'name', page: 1, limit: 50
    });
    const providerOptions = await pool.query(`${optionsQuery.cte} SELECT id, name, format, tags, provider_enabled, gateway_id, gateway_name, gateway_type, gateway_provider_key, gateway_kind FROM visible_providers ORDER BY name, id`, optionsQuery.params);
    const seriesOptions = series.rows.map(row => ({
      value: row.series,
      label: row.series,
      name: row.series,
      series: row.series,
      model_series: row.series,
      series_icon_url: row.series_icon_url || '',
      icon_url: row.series_icon_url || ''
    }));
    if (seriesOptions.length) await attachModelSeriesIcons(pool, seriesOptions);
    const stats = { ...counts.rows[0], provider_count: providers.rows.length };
    let gateways = [];
    try {
      const gatewayRows = await pool.query(`
        SELECT g.id, g.name, g.type, g.base_url, g.enabled, g.model_sync_enabled, g.model_sync_interval_sec,
               g.last_sync_at, g.last_sync_ok, g.last_sync_error,
               (SELECT COUNT(*)::int FROM providers p WHERE p.gateway_id = g.id) AS provider_count,
               (SELECT COUNT(*)::int FROM providers p WHERE p.gateway_id = g.id AND p.enabled) AS enabled_provider_count,
               (SELECT COUNT(*)::int FROM models m JOIN providers p ON p.id = m.provider WHERE p.gateway_id = g.id) AS model_count
        FROM gateways g
        ORDER BY g.name NULLS LAST, g.id
      `);
      gateways = gatewayRows.rows;
    } catch (_) { /* 网关表可能尚未迁移 */ }
    res.json({ view: options.view, team_id: options.teamId ? Number(options.teamId) : null,
      items: options.view === 'models' ? items.rows.map(row => ({
        ...row,
        benchmark_rankings: normalizeExternalRankings(row.benchmark_rankings)
      })) : items.rows, total: options.view === 'models' ? stats.model_count : total,
      page: options.page, limit: options.limit, stats, providers: providers.rows, gateways,
      provider_options: providerOptions.rows,
      series: series.rows.map(row => row.series),
      series_options: seriesOptions });
  } catch (error) {
    Logger.error('[管理模型库] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
module.exports.parseQuery = parseQuery;
module.exports.buildLibraryQuery = buildLibraryQuery;
