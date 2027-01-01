'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, hasDuplicateIds, ensureUserTeamAccess, validateProviderOrder, validateModelOrder, replaceLibraryOrder, validateLibraryProviderAccess, validateLibraryModelAccess, mergeBillingRateQuotes } = require('./shared');
const { attachExpectedMultiplier } = require('../../../utils/expected-multiplier');
const { attachBenchmarkRankings } = require('../../../utils/benchmark-rankings');
const { attachModelSeriesIcons } = require('../../../utils/model-series');
const { enrichAutoMergeLibraryModels } = require('../../../utils/auto-merge-card');


router.get('/models/:id/info', requireAuth, async (req, res) => {
  try {
    const modelId = req.params.id;
    const userId = req.authUser.id;

    const { virtualModelIdFromRef, findVirtualModel } = require('../../../utils/virtual-models');
    if (virtualModelIdFromRef(modelId)) {
      const found = await findVirtualModel(pool, userId, modelId);
      const vm = found?.model;
      if (!vm) return res.status(404).json({ error: '虚拟模型不存在' });
      if (vm.enabled === false) return res.status(403).json({ error: '虚拟模型已停用' });
      const payload = {
        model_id: modelId,
        id: modelId,
        name: vm.name,
        alias: vm.alias || vm.name,
        series: vm.series || 'virtual-model',
        description: vm.description || '',
        input_price_per_1k_tokens: null,
        output_price_per_1k_tokens: null,
        cached_output_price_per_1k_tokens: null,
        reference_input_price_per_1k_tokens: null,
        reference_output_price_per_1k_tokens: null,
        reference_cached_output_price_per_1k_tokens: null,
        rate_limit_rpm: null,
        rate_limit_tpm: null,
        icon_url: '',
        series_icon_url: '',
        created_by: null,
        enabled: true,
        billing_mode: null,
        model_multiplier: 1,
        completion_multiplier: 1,
        cache_multiplier: 1,
        image_ratio: 1,
        upstream_model_id: vm.virtual_model?.id || modelId,
        provider_id: vm.provider_id || 'virtual-model',
        provider_name: vm.provider_name || '虚拟模型',
        provider_base_url: '',
        is_virtual_model: true,
        managed_by: vm.managed_by || 'user',
        is_auto_system: !!vm.is_auto_system,
        auto_variant: vm.auto_variant || (vm.is_auto_system ? 'main' : ''),
        auto_system: vm.auto_system || null,
        virtual_model: vm.virtual_model,
        benchmark_rankings: []
      };
      await enrichAutoMergeLibraryModels(pool, [payload]);
      return res.json(payload);
    }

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
             m.reference_cached_output_price_per_1k_tokens,
             m.rate_limit_rpm, m.rate_limit_tpm, m.icon_url, m.created_by, m.enabled,
             m.billing_mode, m.model_multiplier, m.completion_multiplier, m.cache_multiplier, m.image_ratio,
             (m.automatic_billing_rates_managed AND COALESCE(m.model_multiplier, 1) = 0) AS billing_rate_zero_preserved,
             brh.source AS billing_rate_source, brh.target_multiplier AS billing_rate_target, brh.created_at AS billing_rate_updated_at, brh.details AS billing_rate_details,
             COALESCE(brq.quotes, '[]'::jsonb) AS billing_rate_quotes,
             m.thinking_model_id, m.non_thinking_model_id, m.benchmark_rankings,
             p.name AS provider_name, p.base_url AS provider_base_url, p.notes AS provider_notes, p.enabled AS provider_enabled,
      p.multiplier_rules AS provider_multiplier_rules,
             s.icon_url AS series_icon_url,
             COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS upstream_model_id,
             mtr.ok AS test_ok, mtr.latency_ms AS test_latency_ms,
             mtr.tokens_per_second AS test_tokens_per_second,
             mtr.total_tokens AS test_total_tokens, mtr.error AS test_error,
             mtr.tested_at AS test_tested_at
      FROM models m
      JOIN providers p ON m.provider = p.id
      LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
      LEFT JOIN LATERAL (SELECT source,target_multiplier,created_at,details FROM billing_rate_multiplier_history h WHERE h.model_id=m.id ORDER BY h.created_at DESC LIMIT 1) brh ON TRUE
      LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('source',q.source,'provider_id',q.provider_id,'source_label',COALESCE(p.name,q.source),'upstream_model_id',q.upstream_model_id,'currency',q.currency,'unit',q.unit,'input_price',q.input_price,'output_price',q.output_price,'cached_input_price',q.cached_input_price,'image_input_price',q.image_input_price,'exchange_rate',er.cny_per_unit,'exchange_rate_fetched_at',er.fetched_at,'fetched_at',q.fetched_at,'source_status',COALESCE(s.status,'unknown'),'source_error',s.error) ORDER BY q.source,q.fetched_at DESC) AS quotes FROM (SELECT DISTINCT ON (source) source,provider_id,upstream_model_id,currency,unit,input_price,output_price,cached_input_price,image_input_price,fetched_at FROM billing_rate_quotes WHERE model_id=m.id AND fetched_at >= NOW()-INTERVAL '14 days' ORDER BY source,fetched_at DESC) q LEFT JOIN billing_rate_source_status s ON s.source=q.source LEFT JOIN providers p ON p.id=q.provider_id LEFT JOIN LATERAL (SELECT cny_per_unit,fetched_at FROM billing_rate_exchange_rates WHERE currency=q.currency AND fetched_at > NOW()-INTERVAL '48 hours' ORDER BY fetched_at DESC LIMIT 1) er ON TRUE) brq ON TRUE
      WHERE m.id = $1
    `, [modelId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: '模型不存在' });
    }

    const [row] = await attachExpectedMultiplier(pool, [result.rows[0]]);
    row.series = row.series || '';
    row.model_series = row.series;
    await attachBenchmarkRankings(pool, [row]);
    await attachModelSeriesIcons(pool, [row]);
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
      image_ratio: row.image_ratio,
      billing_rate_zero_preserved: row.billing_rate_zero_preserved,
      billing_rate_source: row.billing_rate_source || null,
      billing_rate_target: row.billing_rate_target ?? null,
      billing_rate_updated_at: row.billing_rate_updated_at || null,
      billing_rate_details: mergeBillingRateQuotes(row.billing_rate_details, row.billing_rate_quotes),
      expected_multiplier: row.expected_multiplier,
      provider_multiplier_factor: row.provider_multiplier_factor,
      provider_multiplier_rule: row.provider_multiplier_rule,
      cache_hit_rate: row.cache_hit_rate,
      thinking_model_id: row.thinking_model_id,
      non_thinking_model_id: row.non_thinking_model_id,
      upstream_model_id: row.upstream_model_id,
      provider_id: row.provider,
      provider_name: row.provider_name,
      provider_base_url: row.provider_base_url || '',
      test_ok: row.test_ok,
      test_latency_ms: row.test_latency_ms,
      test_tokens_per_second: row.test_tokens_per_second,
      test_total_tokens: row.test_total_tokens,
      test_error: row.test_error,
      test_tested_at: row.test_tested_at,
      benchmark_rankings: Array.isArray(row.benchmark_rankings) ? row.benchmark_rankings : []
    });
  } catch (error) {
    Logger.error('[获取模型信息] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
