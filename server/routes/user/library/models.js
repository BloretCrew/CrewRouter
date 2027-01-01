'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, hasDuplicateIds, ensureUserTeamAccess, validateProviderOrder, validateModelOrder, replaceLibraryOrder, validateLibraryProviderAccess, validateLibraryModelAccess, mergeBillingRateQuotes } = require('./shared');
const { attachExpectedMultiplier } = require('../../../utils/expected-multiplier');
const { normalizeExternalRankings, attachBenchmarkRankings } = require('../../../utils/benchmark-rankings');
const { attachModelSeriesIcons, attachModelSeriesIconsInMemory } = require('../../../utils/model-series');
const {
  listVirtualModels, virtualModelIdFromRef, findVirtualModel,
  VIRTUAL_PROVIDER_ID, VIRTUAL_PROVIDER_NAME, VIRTUAL_SERIES,
  AUTO_PROVIDER_ID, AUTO_PROVIDER_NAME, AUTO_SERIES,
} = require('../../../utils/virtual-models');
const { getAutoGroupState } = require('../../../utils/auto-group');
const {
  isAutoMergeVariant, cleanMergeModelLabel, enrichAutoMergeLibraryModels,
} = require('../../../utils/auto-merge-card');
const { attachModelPerformance, getModelCardMetricsV2Enabled } = require('../../../utils/model-performance-store');
const { performanceSortOrderSql } = require('../../../utils/model-performance');

function virtualModelToLibraryModel(vm, team) {
  return {
    model_id: vm.id,
    id: vm.id,
    name: vm.name,
    alias: vm.alias || vm.name,
    provider: vm.provider || 'virtual-model',
    provider_id: vm.provider_id || VIRTUAL_PROVIDER_ID,
    provider_name: vm.provider_name || VIRTUAL_PROVIDER_NAME,
    provider_base_url: '',
    provider_format: '',
    provider_notes: '',
    provider_enabled: true,
    series: vm.is_auto_system ? '' : (vm.series || VIRTUAL_SERIES),
    series_name: vm.is_auto_system ? AUTO_PROVIDER_NAME : (vm.provider_name || VIRTUAL_PROVIDER_NAME),
    description: vm.description || '',
    icon_url: '',
    series_icon_url: '',
    input_price_per_1k_tokens: null,
    output_price_per_1k_tokens: null,
    cached_output_price_per_1k_tokens: null,
    reference_input_price_per_1k_tokens: null,
    reference_output_price_per_1k_tokens: null,
    reference_cached_output_price_per_1k_tokens: null,
    upstream_model_id: vm.virtual_model?.id || vm.id,
    enabled: true,
    created_by: null,
    billing_mode: null,
    model_multiplier: 1,
    completion_multiplier: 1,
    cache_multiplier: 1,
    image_ratio: 1,
    rate_limit_rpm: null,
    rate_limit_tpm: null,
    thinking_model_id: null,
    non_thinking_model_id: null,
    custom_order: false,
    is_hidden: false,
    is_starred: false,
    is_virtual_model: true,
    managed_by: vm.managed_by || 'user',
    is_auto_system: !!vm.is_auto_system,
    auto_variant: vm.auto_variant || (vm.is_auto_system ? 'main' : ''),
    is_auto_merge: !!(vm.is_auto_system && isAutoMergeVariant(vm.auto_variant)),
    display_name: vm.is_auto_system && isAutoMergeVariant(vm.auto_variant) ? cleanMergeModelLabel(vm.name) : undefined,
    auto_system: vm.auto_system || null,
    virtual_model: vm.virtual_model,
    team_id: team?.id ?? null,
    team_name: team?.name || '',
    is_personal: team ? !!team.is_personal : true,
    is_default: team ? !!team.is_default : false,
    test_ok: null,
    test_latency_ms: null,
    test_tokens_per_second: null,
    test_total_tokens: null,
    test_error: null,
    test_tested_at: null,
    benchmark_rankings: [],
  };
}

function matchesVirtualFilters(vm, { search, series, provider, providerId, teamId, starredOnly, freeOnly, testFilter, tagFilter } = {}) {
  if (starredOnly || (testFilter && testFilter !== 'all') || (tagFilter && tagFilter !== 'all')) return false;
  const isAuto = !!vm.is_auto_system;
  const pId = isAuto ? AUTO_PROVIDER_ID : VIRTUAL_PROVIDER_ID;
  const pName = isAuto ? AUTO_PROVIDER_NAME : VIRTUAL_PROVIDER_NAME;
  const pKey = isAuto ? 'auto-system' : 'virtual-model';
  const pSeries = isAuto ? AUTO_SERIES : VIRTUAL_SERIES;
  if (providerId && providerId !== 'all' && providerId !== pId) return false;
  if (provider && provider !== 'all' && provider !== pName && provider !== pKey) return false;
  if (teamId && teamId !== 'all' && !/^\d+$/.test(String(teamId))) return false;
  if (series && series !== 'all' && String(series).toLowerCase() !== pSeries) return false;
  if (search) {
    const q = String(search).toLowerCase();
    const hay = `${vm.name} ${vm.id} ${vm.description || ''} ${pName}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

router.get('/model-library', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    // 并行拉取 Team 列表、系列聚合、星标列表与系列图标目录，避免按 Team 串行往返
    const userTeamsSql = `
        SELECT t.id, t.name, t.description, t.is_personal, t.is_default,
              uto.sort_order AS custom_sort_order
       FROM teams t
       JOIN user_teams ut ON t.id = ut.team_id
       LEFT JOIN user_model_library_team_orders uto
         ON uto.user_id = $1 AND uto.team_id = t.id
       WHERE ut.user_id = $1
       ORDER BY (uto.sort_order IS NULL) ASC, uto.sort_order ASC, t.is_personal DESC, t.name ASC`;

    const starredSql = `
        SELECT m.id AS model_id, m.name, m.alias, m.provider, m.series, m.description,
               m.input_price_per_1k_tokens, m.output_price_per_1k_tokens, m.cached_output_price_per_1k_tokens,
               m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
               m.reference_cached_output_price_per_1k_tokens,
               m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.created_by, m.enabled,
               m.billing_mode, m.model_multiplier, m.completion_multiplier, m.cache_multiplier, m.image_ratio,
               (m.automatic_billing_rates_managed AND COALESCE(m.model_multiplier, 1) = 0) AS billing_rate_zero_preserved,
               COALESCE(brq.quotes, '[]'::jsonb) AS billing_rate_quotes,
               brh.source AS billing_rate_source, brh.target_multiplier AS billing_rate_target, brh.created_at AS billing_rate_updated_at, brh.details AS billing_rate_details,
               m.thinking_model_id, m.non_thinking_model_id, m.benchmark_rankings,
               p.multiplier_rules AS provider_multiplier_rules, p.name AS provider_name, p.base_url AS provider_base_url, p.format AS provider_format, p.notes AS provider_notes, p.enabled AS provider_enabled,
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
        LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
        LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
        LEFT JOIN LATERAL (SELECT source,target_multiplier,created_at,details FROM billing_rate_multiplier_history h WHERE h.model_id=m.id ORDER BY h.created_at DESC LIMIT 1) brh ON TRUE
        LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('source',q.source,'provider_id',q.provider_id,'source_label',COALESCE(p.name,q.source),'upstream_model_id',q.upstream_model_id,'currency',q.currency,'unit',q.unit,'input_price',q.input_price,'output_price',q.output_price,'cached_input_price',q.cached_input_price,'image_input_price',q.image_input_price,'exchange_rate',er.cny_per_unit,'exchange_rate_fetched_at',er.fetched_at,'fetched_at',q.fetched_at,'source_status',COALESCE(s.status,'unknown'),'source_error',s.error) ORDER BY q.source,q.fetched_at DESC) AS quotes FROM (SELECT DISTINCT ON (source) source,provider_id,upstream_model_id,currency,unit,input_price,output_price,cached_input_price,image_input_price,fetched_at FROM billing_rate_quotes WHERE model_id=m.id AND fetched_at >= NOW()-INTERVAL '14 days' ORDER BY source,fetched_at DESC) q LEFT JOIN billing_rate_source_status s ON s.source=q.source LEFT JOIN providers p ON p.id=q.provider_id LEFT JOIN LATERAL (SELECT cny_per_unit,fetched_at FROM billing_rate_exchange_rates WHERE currency=q.currency AND fetched_at > NOW()-INTERVAL '48 hours' ORDER BY fetched_at DESC LIMIT 1) er ON TRUE) brq ON TRUE
        LEFT JOIN user_model_library_hidden_models umh
          ON umh.user_id = ums.user_id AND umh.team_id = ums.team_id
         AND umh.provider_id = ums.provider_id AND umh.model_id = ums.model_id
        WHERE ums.user_id = $1
        ORDER BY ums.created_at DESC, m.name ASC`;

    const metaSql = `
        SELECT
          COUNT(DISTINCT (tm.team_id, m.id))::int AS total_models,
          ARRAY_REMOVE(ARRAY_AGG(DISTINCT COALESCE(s.name, TRIM(m.series))) FILTER (WHERE m.series IS NOT NULL AND TRIM(m.series) <> ''), NULL) AS series_list,
          ARRAY_REMOVE(ARRAY_AGG(DISTINCT jsonb_build_object(
            'name', COALESCE(s.name, TRIM(m.series)),
            'icon_url', s.icon_url
          )) FILTER (WHERE m.series IS NOT NULL AND TRIM(m.series) <> '' AND COALESCE(s.name, TRIM(m.series)) IS NOT NULL), NULL) AS series_options
        FROM team_models tm
        JOIN models m ON tm.model_id = m.id
        JOIN user_teams ut ON ut.team_id = tm.team_id
        LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
        WHERE ut.user_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE`;

    const [userTeamsResult, metaResult, starredResult, seriesIconRows] = await Promise.all([
      pool.query(userTeamsSql, [userId]),
      pool.query(metaSql, [userId]).catch(() => ({ rows: [] })),
      pool.query(starredSql, [userId]).catch(e => {
        Logger.warn(`[获取模型库星标] 跳过: ${e.message}`);
        return { rows: [] };
      }),
      pool.query('SELECT name, icon_url FROM series').then(r => r.rows || []).catch(() => null)
    ]);

    const teams = userTeamsResult.rows;
    if (teams.length === 0) {
      return res.json({ teams: [], starred_models: [] });
    }

    const teamIds = teams.map(t => t.id);
    const personalTeam = teams.find(team => team.is_personal);
    const autoTeam = personalTeam || teams.find(team => team.is_default) || teams[0];

    // 单次批量查询所有 Team 的供应商聚合（替代逐 Team 循环查询）
    const providersSql = `
        SELECT tm.team_id AS team_id, p.id AS provider_id, p.name AS provider_name, p.notes AS provider_notes,
               p.enabled AS provider_enabled,
               COUNT(tm.model_id) AS model_count,
               COUNT(tm.model_id) FILTER (WHERE umh.model_id IS NULL) AS visible_model_count,
               COUNT(tm.model_id) FILTER (WHERE umh.model_id IS NOT NULL) AS hidden_model_count,
               COUNT(DISTINCT LOWER(TRIM(m.series)))
                 FILTER (WHERE m.series IS NOT NULL AND TRIM(m.series) <> '') AS series_count,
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
          ON upo.user_id = $2 AND upo.team_id = tm.team_id AND upo.provider_id = p.id
        LEFT JOIN user_model_library_hidden_providers uhp
          ON uhp.user_id = $2 AND uhp.team_id = tm.team_id AND uhp.provider_id = p.id
        LEFT JOIN user_model_library_hidden_models umh
          ON umh.user_id = $2 AND umh.team_id = tm.team_id AND umh.provider_id = p.id AND umh.model_id = m.id
        WHERE tm.team_id = ANY($1::int[]) AND tm.enabled = TRUE AND m.enabled = TRUE
        GROUP BY tm.team_id, p.id, p.name, p.notes, p.enabled, upo.sort_order, uhp.provider_id
        ORDER BY tm.team_id, (upo.sort_order IS NULL) ASC, upo.sort_order ASC, p.name ASC`;

    // 标签按用户全部可见供应商子查询拉取，与供应商聚合、虚拟模型并行执行
    const tagsSql = `
          SELECT pta.provider_id, pt.id, pt.name, pt.color
          FROM provider_tag_assignments pta
          JOIN provider_tags pt ON pta.tag_id = pt.id
          WHERE pta.provider_id IN (
            SELECT DISTINCT m.provider
            FROM team_models tm
            JOIN models m ON tm.model_id = m.id
            WHERE tm.team_id = ANY($1::int[]) AND tm.enabled = TRUE AND m.enabled = TRUE
          )`;

    const [providersResult, tagsResult, personalVirtual, personalAutoState] = await Promise.all([
      pool.query(providersSql, [teamIds, userId]),
      pool.query(tagsSql, [teamIds]).catch(() => ({ rows: [] })),
      autoTeam ? listVirtualModels(pool, userId).catch(() => []) : Promise.resolve([]),
      autoTeam ? getAutoGroupState(pool, userId, { refresh: true }).catch(() => null) : Promise.resolve(null)
    ]);

    const tagMap = new Map();
    for (const row of tagsResult.rows || []) {
      let arr = tagMap.get(row.provider_id);
      if (!arr) { arr = []; tagMap.set(row.provider_id, arr); }
      arr.push({ id: row.id, name: row.name, color: row.color });
    }

    const providerRowsByTeam = new Map();
    for (const row of providersResult.rows) {
      const key = String(row.team_id);
      let list = providerRowsByTeam.get(key);
      if (!list) { list = []; providerRowsByTeam.set(key, list); }
      list.push(row);
    }

    const allAutoModels = [];
    const teamsWithModels = teams.map(team => {
      const teamProviders = (providerRowsByTeam.get(String(team.id)) || []).map(row => {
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
          tags: tagMap.get(row.provider_id) || [],
          models: [],
          models_loaded: false
        };
      });
      const autoVirtual = personalVirtual.filter(vm => vm.is_auto_system);
      if (team.is_personal) {
        const manualVirtual = personalVirtual.filter(vm => !vm.is_auto_system);
        if (manualVirtual.length > 0) {
          teamProviders.push({
            provider_id: VIRTUAL_PROVIDER_ID,
            provider_name: VIRTUAL_PROVIDER_NAME,
            provider_notes: '由你的快捷指令发布的虚拟模型，仅你本人可见',
            provider_enabled: true,
            is_hidden: false,
            is_virtual_provider: true,
            model_count: manualVirtual.length,
            visible_model_count: manualVirtual.length,
            hidden_model_count: 0,
            series_count: 1,
            custom_order: false,
            test_summary: { total: manualVirtual.length, tested: 0, success: 0, failed: 0, untested: manualVirtual.length, avg_latency_ms: null, avg_tokens_per_second: null, latest_tested_at: null },
            tags: [],
            models: manualVirtual.map(vm => virtualModelToLibraryModel(vm, team)),
            models_loaded: true
          });
        }
      }
      if (autoTeam && String(team.id) === String(autoTeam.id) && personalAutoState && personalAutoState.enabled !== false) {
        const autoVariantState = (vm) => {
          const kind = vm.auto_variant || 'main';
          return personalAutoState.variants?.[kind] || personalAutoState;
        };
        const isVariantCallable = (vm) => {
          const state = autoVariantState(vm);
          return state && state.enabled !== false && ['ready', 'degraded', 'unavailable'].includes(state.status);
        };
        const variantOrder = new Map((personalAutoState.groups || []).map((g, index) => [g.variant, index]));
        const visibleAutoVirtual = autoVirtual.filter(isVariantCallable).sort((a, b) => {
          const ai = variantOrder.has(a.auto_variant || 'main') ? variantOrder.get(a.auto_variant || 'main') : Number.MAX_SAFE_INTEGER;
          const bi = variantOrder.has(b.auto_variant || 'main') ? variantOrder.get(b.auto_variant || 'main') : Number.MAX_SAFE_INTEGER;
          return ai - bi;
        });
        const autoModels = visibleAutoVirtual.map(vm => {
          const model = virtualModelToLibraryModel(vm, team);
          const state = autoVariantState(vm);
          model.auto_system = state;
          model.description = state.reason || model.description;
          return model;
        });
        teamProviders.push({
          provider_id: AUTO_PROVIDER_ID,
          provider_name: AUTO_PROVIDER_NAME,
          provider_notes: personalAutoState.reason || '根据最近 14 天使用较多的模型自动生成的合并模型',
          provider_enabled: true,
          is_hidden: false,
          is_virtual_provider: true,
          is_auto_system: true,
          auto_system: personalAutoState,
          model_count: autoModels.length,
          visible_model_count: autoModels.length,
          hidden_model_count: 0,
          series_count: 1,
          custom_order: false,
          test_summary: { total: autoModels.length, tested: 0, success: 0, failed: 0, untested: autoModels.length, avg_latency_ms: null, avg_tokens_per_second: null, latest_tested_at: null },
          tags: [],
          models: autoModels,
          models_loaded: true
        });
        allAutoModels.push(...autoModels);
      }
      return {
        team_id: team.id,
        team_name: team.name,
        team_description: team.description,
        is_personal: team.is_personal || false,
        is_default: team.is_default || false,
        custom_order: team.custom_sort_order != null,
        providers: teamProviders
      };
    });

    // 聚合可用系列（供筛选下拉，无需展开供应商）——复用单条 meta 查询的总数
    let availableSeries = [];
    let availableSeriesOptions = [];
    const metaRow = metaResult.rows[0] || {};
    const seriesRaw = metaRow.series_list || [];
    availableSeries = (Array.isArray(seriesRaw) ? seriesRaw : [])
      .filter(s => s && String(s).trim())
      .map(s => String(s))
      .sort((a, b) => a.localeCompare(b));
    if (Array.isArray(metaRow.series_options)) {
      const byName = new Map();
      for (const rawOption of metaRow.series_options) {
        if (!rawOption || typeof rawOption !== 'object') continue;
        const name = String(rawOption.name ?? '').trim();
        if (!name) continue;
        const iconUrl = String(rawOption.icon_url ?? '').trim();
        if (!byName.has(name) || (!byName.get(name) && iconUrl)) byName.set(name, iconUrl);
      }
      availableSeriesOptions = availableSeries.map(name => ({
        value: name,
        label: name,
        name,
        series: name,
        model_series: name,
        series_icon_url: byName.get(name) || '',
        icon_url: byName.get(name) || ''
      }));
    } else {
      availableSeriesOptions = availableSeries.map(name => ({
        value: name,
        label: name,
        name,
        series: name,
        model_series: name,
        series_icon_url: '',
        icon_url: ''
      }));
    }

    const seriesOpts = seriesIconRows ? { seriesRows: seriesIconRows } : {};
    attachModelSeriesIconsInMemory(availableSeriesOptions, seriesOpts);

    const starredModels = starredResult.rows.map(row => ({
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
      reference_cached_output_price_per_1k_tokens: row.reference_cached_output_price_per_1k_tokens,
      rate_limit_rpm: row.rate_limit_rpm,
      rate_limit_tpm: row.rate_limit_tpm,
      icon_url: row.icon_url,
      series_icon_url: row.series_icon_url,
      created_by: row.created_by,
      enabled: row.enabled,
      billing_mode: row.billing_mode,
      model_multiplier: row.model_multiplier,
      completion_multiplier: row.completion_multiplier,
      cache_multiplier: row.cache_multiplier,
      provider_multiplier_rules: row.provider_multiplier_rules || [],
      image_ratio: row.image_ratio,
      billing_rate_zero_preserved: row.billing_rate_zero_preserved,
      billing_rate_source: row.billing_rate_source || null,
      billing_rate_target: row.billing_rate_target ?? null,
      billing_rate_updated_at: row.billing_rate_updated_at || null,
      billing_rate_details: mergeBillingRateQuotes(row.billing_rate_details, row.billing_rate_quotes),
      thinking_model_id: row.thinking_model_id,
      non_thinking_model_id: row.non_thinking_model_id,
      upstream_model_id: row.upstream_model_id,
      provider_id: row.provider,
      provider_name: row.provider_name,
      provider_base_url: row.provider_base_url || '',
      provider_icon_url: row.series_icon_url,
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
      test_tested_at: row.test_tested_at,
      benchmark_rankings: normalizeExternalRankings(row.benchmark_rankings)
    }));
    await Promise.all([
      attachExpectedMultiplier(pool, starredModels),
      attachBenchmarkRankings(pool, starredModels)
    ]);
    attachModelSeriesIconsInMemory(starredModels, seriesOpts);
    if (await getModelCardMetricsV2Enabled(pool)) {
      await attachModelPerformance(starredModels, pool);
    }

    await enrichAutoMergeLibraryModels(pool, allAutoModels);

    const autoModelCount = personalAutoState && personalAutoState.enabled !== false
      ? personalVirtual.filter(vm => vm.is_auto_system).filter(vm => {
        const state = personalAutoState.variants?.[vm.auto_variant || 'main'] || personalAutoState;
        return state && state.enabled !== false && ['ready', 'degraded', 'unavailable'].includes(state.status);
      }).length
      : 0;
    const totalModels = (Number(metaRow.total_models) || 0)
      + personalVirtual.filter(vm => !vm.is_auto_system).length + autoModelCount;

    res.json({
      teams: teamsWithModels,
      starred_models: starredModels,
      available_series: availableSeries,
      available_series_options: availableSeriesOptions,
      auto_system: personalAutoState,
      total_models: totalModels
    });
  } catch (error) {
    Logger.error('[获取模型库] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/model-library/search', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const page = Math.max(parseInt(req.query.page || '1', 10) || 1, 1);
    const requestedLimit = parseInt(req.query.limit || '30', 10) || 30;
    const limit = Math.min(Math.max(requestedLimit, 1), 50);
    const offset = (page - 1) * limit;
    const search = String(req.query.q || req.query.search || '').trim();
    const provider = String(req.query.provider || 'all');
    const providerId = String(req.query.provider_id || '').trim();
    const teamId = String(req.query.team_id || '').trim();
    const format = String(req.query.format || 'all').trim();
    const series = String(req.query.series || 'all');
    const testFilter = String(req.query.test || 'all');
    const performanceFilter = String(req.query.performance || 'any');
    const tagFilter = String(req.query.tag || 'all');
    const sort = String(req.query.sort || 'default');
    const starredOnly = req.query.starred === '1' || req.query.starred === 'true';
    const freeOnly = req.query.free === '1' || req.query.free === 'true';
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
      const escapedSearch = search.replace(/[\\%_]/g, '\\$&');
      queryParams.push(`%${escapedSearch}%`);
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

    if (providerId && providerId !== 'all') {
      queryParams.push(providerId);
      whereClauses.push(`p.id = $${queryParams.length}`);
    } else if (provider && provider !== 'all') {
      queryParams.push(provider);
      whereClauses.push(`p.name = $${queryParams.length}`);
    }

    if (teamId && teamId !== 'all' && /^[1-9]\d*$/.test(teamId)) {
      queryParams.push(parseInt(teamId, 10));
      whereClauses.push(`t.id = $${queryParams.length}`);
    }

    if (format && format !== 'all') {
      queryParams.push(format);
      whereClauses.push(`LOWER(COALESCE(p.format, '')) = LOWER($${queryParams.length})`);
    }

    if (starredOnly) {
      whereClauses.push(`EXISTS (
        SELECT 1 FROM user_model_library_starred_models ums_f
        WHERE ums_f.user_id = $1 AND ums_f.team_id = tm.team_id
          AND ums_f.provider_id = m.provider AND ums_f.model_id = m.id
      )`);
    }

    if (freeOnly) {
      whereClauses.push('(COALESCE(m.input_price_per_1k_tokens, 0) = 0 AND COALESCE(m.output_price_per_1k_tokens, 0) = 0)');
    }

    if (series && series !== 'all') {
      queryParams.push(series);
      whereClauses.push(`LOWER(TRIM(m.series)) = LOWER(TRIM($${queryParams.length}))`);
    }

    if (testFilter === 'pass') {
      whereClauses.push('mtr.ok IS TRUE');
    } else if (testFilter === 'fail') {
      whereClauses.push('mtr.ok IS FALSE');
    } else if (testFilter === 'untested') {
      whereClauses.push('mtr.ok IS NULL');
    }
    if (performanceFilter === 'ok' || performanceFilter === 'insufficient' || performanceFilter === 'no_data') {
      queryParams.push(performanceFilter);
      whereClauses.push(`COALESCE(mps.state, 'no_data') = $${queryParams.length}`);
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
    const orderBy = performanceSortOrderSql(sort) || orderByMap[sort] || orderByMap.default;
    const whereSql = whereClauses.join(' AND ');

    const dataParams = [...queryParams, limit, offset];
    const limitParam = queryParams.length + 1;
    const offsetParam = queryParams.length + 2;
    const personalTeamPromise = pool.query(
      'SELECT t.id, t.name, t.is_personal, t.is_default FROM teams t JOIN user_teams ut ON ut.team_id = t.id WHERE ut.user_id = $1 AND t.is_personal = TRUE LIMIT 1',
      [userId]
    ).then(r => r.rows[0]).catch(() => null);

    const [countResult, modelsResult, personalTeam] = await Promise.all([
      pool.query(`
      SELECT COUNT(*) AS total
      FROM team_models tm
      JOIN models m ON tm.model_id = m.id
      JOIN providers p ON m.provider = p.id
      JOIN teams t ON t.id = tm.team_id
      JOIN user_teams ut ON ut.team_id = t.id
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      LEFT JOIN model_performance_snapshots mps ON mps.model_id = m.id AND mps.provider_id = m.provider
      WHERE ${whereSql}
    `, queryParams),
      pool.query(`
      SELECT m.id AS model_id, m.name, m.alias, m.provider, m.series, m.description,
             m.input_price_per_1k_tokens, m.output_price_per_1k_tokens, m.cached_output_price_per_1k_tokens,
             m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
             m.reference_cached_output_price_per_1k_tokens,
             m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.created_by, m.enabled,
             m.billing_mode, m.model_multiplier, m.completion_multiplier, m.cache_multiplier, m.image_ratio,
             (m.automatic_billing_rates_managed AND COALESCE(m.model_multiplier, 1) = 0) AS billing_rate_zero_preserved,
             COALESCE(brq.quotes, '[]'::jsonb) AS billing_rate_quotes,
             brh.source AS billing_rate_source, brh.target_multiplier AS billing_rate_target, brh.created_at AS billing_rate_updated_at, brh.details AS billing_rate_details,
             m.thinking_model_id, m.non_thinking_model_id, m.benchmark_rankings,
             p.multiplier_rules AS provider_multiplier_rules, p.name AS provider_name, p.base_url AS provider_base_url, p.format AS provider_format, p.notes AS provider_notes, p.enabled AS provider_enabled,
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
      LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      LEFT JOIN model_performance_snapshots mps ON mps.model_id = m.id AND mps.provider_id = m.provider
      LEFT JOIN LATERAL (SELECT source,target_multiplier,created_at,details FROM billing_rate_multiplier_history h WHERE h.model_id=m.id ORDER BY h.created_at DESC LIMIT 1) brh ON TRUE
      LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('source',q.source,'provider_id',q.provider_id,'source_label',COALESCE(p.name,q.source),'upstream_model_id',q.upstream_model_id,'currency',q.currency,'unit',q.unit,'input_price',q.input_price,'output_price',q.output_price,'cached_input_price',q.cached_input_price,'image_input_price',q.image_input_price,'exchange_rate',er.cny_per_unit,'exchange_rate_fetched_at',er.fetched_at,'fetched_at',q.fetched_at,'source_status',COALESCE(s.status,'unknown'),'source_error',s.error) ORDER BY q.source,q.fetched_at DESC) AS quotes FROM (SELECT DISTINCT ON (source) source,provider_id,upstream_model_id,currency,unit,input_price,output_price,cached_input_price,image_input_price,fetched_at FROM billing_rate_quotes WHERE model_id=m.id AND fetched_at >= NOW()-INTERVAL '14 days' ORDER BY source,fetched_at DESC) q LEFT JOIN billing_rate_source_status s ON s.source=q.source LEFT JOIN providers p ON p.id=q.provider_id LEFT JOIN LATERAL (SELECT cny_per_unit,fetched_at FROM billing_rate_exchange_rates WHERE currency=q.currency AND fetched_at > NOW()-INTERVAL '48 hours' ORDER BY fetched_at DESC LIMIT 1) er ON TRUE) brq ON TRUE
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
    `, dataParams),
      personalTeamPromise
    ]);
    const total = parseInt(countResult.rows[0]?.total, 10) || 0;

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
      reference_cached_output_price_per_1k_tokens: row.reference_cached_output_price_per_1k_tokens,
      rate_limit_rpm: row.rate_limit_rpm,
      rate_limit_tpm: row.rate_limit_tpm,
      icon_url: row.icon_url,
      series_icon_url: row.series_icon_url,
      created_by: row.created_by,
      enabled: row.enabled,
      billing_mode: row.billing_mode,
      model_multiplier: row.model_multiplier,
      completion_multiplier: row.completion_multiplier,
      cache_multiplier: row.cache_multiplier,
      provider_multiplier_rules: row.provider_multiplier_rules || [],
      image_ratio: row.image_ratio,
      billing_rate_zero_preserved: row.billing_rate_zero_preserved,
      billing_rate_source: row.billing_rate_source || null,
      billing_rate_target: row.billing_rate_target ?? null,
      billing_rate_updated_at: row.billing_rate_updated_at || null,
      billing_rate_details: mergeBillingRateQuotes(row.billing_rate_details, row.billing_rate_quotes),
      thinking_model_id: row.thinking_model_id,
      non_thinking_model_id: row.non_thinking_model_id,
      upstream_model_id: row.upstream_model_id,
      provider_id: row.provider,
      provider_name: row.provider_name,
      provider_base_url: row.provider_base_url || '',
      provider_format: row.provider_format || '',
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
      test_tested_at: row.test_tested_at,
      benchmark_rankings: normalizeExternalRankings(row.benchmark_rankings)
    }));

    await Promise.all([
      attachExpectedMultiplier(pool, models),
      attachBenchmarkRankings(pool, models),
      attachModelSeriesIcons(pool, models)
    ]);

    let mergedTotal = total;
    let pendingVirtualModels = [];
    if (personalTeam && (!teamId || teamId === 'all' || String(personalTeam.id) === String(teamId))) {
      const virtualModels = (await listVirtualModels(pool, userId))
        .filter(vm => matchesVirtualFilters(vm, { search, series, provider, providerId, teamId, starredOnly, freeOnly, testFilter, tagFilter }));
      if (virtualModels.length) {
        mergedTotal += virtualModels.length;
        if (page === 1) {
          pendingVirtualModels = virtualModels.map(vm => ({
            ...virtualModelToLibraryModel(vm, personalTeam),
            provider_format: '',
            provider_notes: '',
            provider_icon_url: '',
          }));
        }
      }
    }

    if (await getModelCardMetricsV2Enabled(pool)) {
      await attachModelPerformance(models, pool);
    }
    if (pendingVirtualModels.length) {
      await enrichAutoMergeLibraryModels(pool, pendingVirtualModels);
      models.unshift(...pendingVirtualModels);
    }

    res.json({
      models,
      pagination: {
        page,
        limit,
        total: mergedTotal,
        total_pages: Math.ceil(mergedTotal / limit) || 1,
        has_prev: page > 1,
        has_next: offset + models.length < mergedTotal
      }
    });
  } catch (error) {
    Logger.error('[模型库全局搜索] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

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
    const performanceFilter = String(req.query.performance || 'any');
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

    if (providerId === VIRTUAL_PROVIDER_ID) {
      const teamInfo = await pool.query('SELECT id, name, is_personal, is_default FROM teams WHERE id = $1', [teamId]);
      const team = teamInfo.rows[0];
      if (!team?.is_personal) return res.status(403).json({ error: '虚拟模型仅在个人 Team 可见' });
      let virtualModels = await listVirtualModels(pool, userId);
      virtualModels = virtualModels
        .filter(vm => !vm.is_auto_system)
        .filter(vm => matchesVirtualFilters(vm, { search, series }));
      const totalVirtual = virtualModels.length;
      const paged = virtualModels.slice(offset, offset + limit).map(vm => virtualModelToLibraryModel(vm, team));
      if (sort === 'name_desc') paged.reverse();
      return res.json({
        team_id: teamId,
        provider_id: VIRTUAL_PROVIDER_ID,
        provider_name: VIRTUAL_PROVIDER_NAME,
        models: paged,
        pagination: {
          page,
          limit,
          total: totalVirtual,
          total_pages: Math.ceil(totalVirtual / limit) || 1,
          has_prev: page > 1,
          has_next: offset + paged.length < totalVirtual
        }
      });
    }

    if (providerId === AUTO_PROVIDER_ID) {
      const teamInfo = await pool.query('SELECT id, name, is_personal, is_default FROM teams WHERE id = $1', [teamId]);
      const team = teamInfo.rows[0];
      if (!team) return res.status(404).json({ error: 'Team 不存在' });
      const autoState = await getAutoGroupState(pool, userId, { refresh: true }).catch(() => null);
      if (!autoState || autoState.enabled === false) {
        return res.json({
          team_id: teamId,
          provider_id: AUTO_PROVIDER_ID,
          provider_name: AUTO_PROVIDER_NAME,
          is_auto_system: true,
          auto_system: autoState,
          models: [],
          pagination: { page, limit, total: 0, total_pages: 1, has_prev: false, has_next: false }
        });
      }
      const variantStateOf = (vm) => {
        const kind = vm.auto_variant || 'main';
        return autoState.variants?.[kind] || autoState;
      };
      let autoModels = (await listVirtualModels(pool, userId))
        .filter(vm => vm.is_auto_system)
        .filter(vm => {
          const state = variantStateOf(vm);
          return state && state.enabled !== false && ['ready', 'degraded', 'unavailable'].includes(state.status);
        })
        .sort((a, b) => {
          const order = new Map((autoState.groups || []).map((g, index) => [g.variant, index]));
          const ai = order.has(a.auto_variant || 'main') ? order.get(a.auto_variant || 'main') : Number.MAX_SAFE_INTEGER;
          const bi = order.has(b.auto_variant || 'main') ? order.get(b.auto_variant || 'main') : Number.MAX_SAFE_INTEGER;
          return ai - bi;
        });
      autoModels = autoModels.filter(vm => matchesVirtualFilters(vm, { search, series }));
      const paged = autoModels.slice(offset, offset + limit).map(vm => {
        const model = virtualModelToLibraryModel(vm, team);
        const state = variantStateOf(vm);
        model.auto_system = state;
        model.description = state.reason || model.description;
        return model;
      });
      await enrichAutoMergeLibraryModels(pool, paged);
      if (sort === 'name_desc') paged.reverse();
      return res.json({
        team_id: teamId,
        provider_id: AUTO_PROVIDER_ID,
        provider_name: AUTO_PROVIDER_NAME,
        is_auto_system: true,
        auto_system: autoState,
        models: paged,
        pagination: {
          page, limit, total: autoModels.length,
          total_pages: Math.ceil(autoModels.length / limit) || 1,
          has_prev: page > 1,
          has_next: offset + paged.length < autoModels.length
        }
      });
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
      whereClauses.push(`LOWER(TRIM(m.series)) = LOWER(TRIM($${queryParams.length}))`);
    }

    if (testFilter === 'pass') {
      whereClauses.push('mtr.ok IS TRUE');
    } else if (testFilter === 'fail') {
      whereClauses.push('mtr.ok IS FALSE');
    } else if (testFilter === 'untested') {
      whereClauses.push('mtr.ok IS NULL');
    }
    if (performanceFilter === 'ok' || performanceFilter === 'insufficient' || performanceFilter === 'no_data') {
      queryParams.push(performanceFilter);
      whereClauses.push(`COALESCE(mps.state, 'no_data') = $${queryParams.length}`);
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
    const orderBy = performanceSortOrderSql(sort) || orderByMap[sort] || orderByMap.default;
    const whereSql = whereClauses.join(' AND ');

    const dataParams = [...queryParams, limit, offset];
    const limitParam = queryParams.length + 1;
    const offsetParam = queryParams.length + 2;
    const [countResult, modelsResult] = await Promise.all([
      pool.query(`
      SELECT COUNT(*) AS total
      FROM team_models tm
      JOIN models m ON tm.model_id = m.id
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      LEFT JOIN model_performance_snapshots mps ON mps.model_id = m.id AND mps.provider_id = m.provider
      WHERE ${whereSql}
    `, queryParams),
      pool.query(`
      SELECT m.id AS model_id, m.name, m.alias, m.provider, m.series, m.description,
             m.input_price_per_1k_tokens, m.output_price_per_1k_tokens, m.cached_output_price_per_1k_tokens,
             m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens,
             m.reference_cached_output_price_per_1k_tokens,
             m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.created_by, m.enabled,
             m.billing_mode, m.model_multiplier, m.completion_multiplier, m.cache_multiplier, m.image_ratio,
             (m.automatic_billing_rates_managed AND COALESCE(m.model_multiplier, 1) = 0) AS billing_rate_zero_preserved,
             COALESCE(brq.quotes, '[]'::jsonb) AS billing_rate_quotes,
             brh.source AS billing_rate_source, brh.target_multiplier AS billing_rate_target, brh.created_at AS billing_rate_updated_at, brh.details AS billing_rate_details,
             m.thinking_model_id, m.non_thinking_model_id, m.benchmark_rankings,
             p.multiplier_rules AS provider_multiplier_rules, p.name AS provider_name, p.base_url AS provider_base_url, p.format AS provider_format, p.notes AS provider_notes, p.enabled AS provider_enabled,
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
      LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      LEFT JOIN model_performance_snapshots mps ON mps.model_id = m.id AND mps.provider_id = m.provider
      LEFT JOIN LATERAL (SELECT source,target_multiplier,created_at,details FROM billing_rate_multiplier_history h WHERE h.model_id=m.id ORDER BY h.created_at DESC LIMIT 1) brh ON TRUE
      LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('source',q.source,'provider_id',q.provider_id,'source_label',COALESCE(p.name,q.source),'upstream_model_id',q.upstream_model_id,'currency',q.currency,'unit',q.unit,'input_price',q.input_price,'output_price',q.output_price,'cached_input_price',q.cached_input_price,'image_input_price',q.image_input_price,'exchange_rate',er.cny_per_unit,'exchange_rate_fetched_at',er.fetched_at,'fetched_at',q.fetched_at,'source_status',COALESCE(s.status,'unknown'),'source_error',s.error) ORDER BY q.source,q.fetched_at DESC) AS quotes FROM (SELECT DISTINCT ON (source) source,provider_id,upstream_model_id,currency,unit,input_price,output_price,cached_input_price,image_input_price,fetched_at FROM billing_rate_quotes WHERE model_id=m.id AND fetched_at >= NOW()-INTERVAL '14 days' ORDER BY source,fetched_at DESC) q LEFT JOIN billing_rate_source_status s ON s.source=q.source LEFT JOIN providers p ON p.id=q.provider_id LEFT JOIN LATERAL (SELECT cny_per_unit,fetched_at FROM billing_rate_exchange_rates WHERE currency=q.currency AND fetched_at > NOW()-INTERVAL '48 hours' ORDER BY fetched_at DESC LIMIT 1) er ON TRUE) brq ON TRUE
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
    `, dataParams)
    ]);
    const total = parseInt(countResult.rows[0]?.total, 10) || 0;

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
      reference_cached_output_price_per_1k_tokens: row.reference_cached_output_price_per_1k_tokens,
      rate_limit_rpm: row.rate_limit_rpm,
      rate_limit_tpm: row.rate_limit_tpm,
      icon_url: row.icon_url,
      series_icon_url: row.series_icon_url,
      created_by: row.created_by,
      enabled: row.enabled,
      billing_mode: row.billing_mode,
      model_multiplier: row.model_multiplier,
      completion_multiplier: row.completion_multiplier,
      cache_multiplier: row.cache_multiplier,
      provider_multiplier_rules: row.provider_multiplier_rules || [],
      image_ratio: row.image_ratio,
      billing_rate_zero_preserved: row.billing_rate_zero_preserved,
      billing_rate_source: row.billing_rate_source || null,
      billing_rate_target: row.billing_rate_target ?? null,
      billing_rate_updated_at: row.billing_rate_updated_at || null,
      billing_rate_details: mergeBillingRateQuotes(row.billing_rate_details, row.billing_rate_quotes),
      thinking_model_id: row.thinking_model_id,
      non_thinking_model_id: row.non_thinking_model_id,
      upstream_model_id: row.upstream_model_id,
      provider_id: row.provider,
      provider_name: row.provider_name,
      provider_base_url: row.provider_base_url || '',
      custom_order: row.custom_sort_order != null,
      is_hidden: !!row.is_hidden,
      is_starred: !!row.is_starred,
      test_ok: row.test_ok,
      test_latency_ms: row.test_latency_ms,
      test_tokens_per_second: row.test_tokens_per_second,
      test_total_tokens: row.test_total_tokens,
      test_error: row.test_error,
      test_tested_at: row.test_tested_at,
      benchmark_rankings: normalizeExternalRankings(row.benchmark_rankings)
    }));

    await Promise.all([
      attachExpectedMultiplier(pool, models),
      attachBenchmarkRankings(pool, models),
      attachModelSeriesIcons(pool, models)
    ]);
    if (await getModelCardMetricsV2Enabled(pool)) {
      await attachModelPerformance(models, pool);
    }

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

module.exports = router;
