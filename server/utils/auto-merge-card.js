'use strict';

// 自动路由「合并·…」模型卡片：与普通模型卡片共用 _renderModelLibraryItem 渲染。
// 这里把代表成员模型的系列、图标、榜单、倍率与实测指标补到合并模型上，
// 使其卡面信息与普通模型卡片保持一致；model_id 仍为可路由的虚拟模型引用。

const { attachExpectedMultiplier } = require('./expected-multiplier');
const { attachBenchmarkRankings } = require('./benchmark-rankings');
const { attachModelSeriesIcons } = require('./model-series');
const { attachModelPerformance, getModelCardMetricsV2Enabled } = require('./model-performance-store');

function isAutoMergeVariant(variant) {
  return String(variant || '').startsWith('merge-');
}

function isAutoMergeLibraryModel(model) {
  if (!model || typeof model !== 'object') return false;
  if (model.is_auto_merge) return true;
  return !!(model.is_auto_system && isAutoMergeVariant(model.auto_variant || model.auto_system?.variant));
}

function cleanMergeModelLabel(name) {
  return String(name || '').replace(/^合并·\s*/, '').trim();
}

function memberModelIdsOf(model) {
  const state = model?.auto_system && typeof model.auto_system === 'object' ? model.auto_system : {};
  const lists = [state.members, state.available_members, model?.virtual_model?.auto_system?.members];
  for (const list of lists) {
    if (!Array.isArray(list) || !list.length) continue;
    const ids = list.map(m => m && (m.model_id || m.id)).filter(Boolean).map(String);
    if (ids.length) return [...new Set(ids)];
  }
  return [];
}

async function enrichAutoMergeLibraryModels(db, models) {
  if (!db || typeof db.query !== 'function' || !Array.isArray(models) || !models.length) return models;
  const targets = models.filter(isAutoMergeLibraryModel);
  if (!targets.length) return models;

  const candidateIdsByModel = new Map();
  const allIds = new Set();
  for (const model of targets) {
    model.is_auto_merge = true;
    model.display_name = cleanMergeModelLabel(model.name);
    const ids = memberModelIdsOf(model);
    candidateIdsByModel.set(model, ids);
    for (const id of ids) allIds.add(id);
  }
  if (!allIds.size) return models;

  const result = await db.query(`
    SELECT m.id AS model_id, m.provider AS provider_id, m.provider AS provider,
           m.name, m.alias, m.series,
           COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS upstream_model_id,
           m.icon_url, m.model_multiplier, m.completion_multiplier, m.cache_multiplier, m.image_ratio,
           m.billing_mode, m.reference_input_price_per_1k_tokens,
           m.reference_output_price_per_1k_tokens, m.reference_cached_output_price_per_1k_tokens,
           m.benchmark_rankings,
           p.name AS provider_name, p.enabled AS provider_enabled,
           mtr.ok AS test_ok, mtr.latency_ms AS test_latency_ms,
           mtr.tokens_per_second AS test_tokens_per_second, mtr.tested_at AS test_tested_at
    FROM models m
    LEFT JOIN providers p ON p.id = m.provider
    LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
    WHERE m.id = ANY($1)
  `, [[...allIds]]).catch(() => ({ rows: [] }));

  const rows = result.rows || [];
  if (!rows.length) return models;

  await Promise.all([
    attachExpectedMultiplier(db, rows).catch(() => rows),
    attachBenchmarkRankings(db, rows).catch(() => rows),
    attachModelSeriesIcons(db, rows).catch(() => rows),
  ]);
  if (await getModelCardMetricsV2Enabled(db)) {
    await attachModelPerformance(rows, db).catch(() => {});
  }

  const byId = new Map(rows.map(row => [String(row.model_id), row]));
  for (const model of targets) {
    const ids = candidateIdsByModel.get(model) || [];
    let rep = null;
    for (const id of ids) {
      if (byId.has(id)) { rep = byId.get(id); break; }
    }
    if (!rep) continue;
    if (!model.display_name) model.display_name = rep.name || model.name;

    const testedRep = ids.map(id => byId.get(id)).find(r => r && r.test_ok === true && r.test_latency_ms != null) || rep;
    model.series = rep.series || '';
    model.series_name = rep.series || model.series_name || '';
    model.icon_url = rep.icon_url || '';
    model.series_icon_url = rep.series_icon_url || '';
    model.upstream_model_id = rep.upstream_model_id || model.upstream_model_id;
    model.model_multiplier = rep.model_multiplier ?? 1;
    if (rep.expected_multiplier !== undefined) model.expected_multiplier = rep.expected_multiplier;
    model.cache_multiplier = rep.cache_multiplier ?? 1;
    model.provider_multiplier_factor = rep.provider_multiplier_factor;
    model.cache_hit_rate = rep.cache_hit_rate ?? null;
    model.image_ratio = rep.image_ratio ?? 1;
    model.reference_input_price_per_1k_tokens = rep.reference_input_price_per_1k_tokens ?? null;
    model.reference_output_price_per_1k_tokens = rep.reference_output_price_per_1k_tokens ?? null;
    model.reference_cached_output_price_per_1k_tokens = rep.reference_cached_output_price_per_1k_tokens ?? null;
    model.benchmark_rankings = Array.isArray(rep.benchmark_rankings) ? rep.benchmark_rankings : [];
    model.test_ok = testedRep.test_ok ?? null;
    model.test_latency_ms = testedRep.test_latency_ms ?? null;
    model.test_tokens_per_second = testedRep.test_tokens_per_second ?? null;
    model.test_tested_at = testedRep.test_tested_at || null;
    if (rep.performance && typeof rep.performance === 'object') model.performance = rep.performance;
    else delete model.performance;
  }
  return models;
}

module.exports = {
  isAutoMergeVariant,
  isAutoMergeLibraryModel,
  cleanMergeModelLabel,
  enrichAutoMergeLibraryModels,
};
