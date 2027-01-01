#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { enrichAutoMergeLibraryModels } = require('../utils/auto-merge-card');

async function main() {
  const memberRows = [
    {
      model_id: 'm-p1', provider_id: 'p1', provider: 'p1', name: 'Kimi K3.2 Flash', alias: 'Kimi K3.2 Flash',
      series: 'Kimi', upstream_model_id: 'kimi-k3.2-flash', icon_url: '', model_multiplier: 0.5, cache_multiplier: 1,
      reference_input_price_per_1k_tokens: 0.002, reference_output_price_per_1k_tokens: 0.008,
      benchmark_rankings: [{ source: 'arena', category: 'Overall', rank: 12, score: 1400, model_id: 'kimi-k3.2-flash' }],
      provider_name: '供应商一', provider_enabled: true, test_ok: true, test_latency_ms: 1234, test_tokens_per_second: 55.5, test_tested_at: '2027-01-01T00:00:00Z',
    },
    {
      model_id: 'm-p2', provider_id: 'p2', provider: 'p2', name: 'Kimi K3.2 Flash', alias: '',
      series: 'Kimi', upstream_model_id: 'kimi-k3.2-flash', icon_url: '', model_multiplier: 0.8, cache_multiplier: 1,
      benchmark_rankings: [], provider_name: '供应商二', provider_enabled: true, test_ok: true, test_latency_ms: 900, test_tokens_per_second: 60,
    },
  ];

  const mockDb = {
    async query(sql, params) {
      if (!/FROM models m\b/.test(sql)) return { rows: [] };
      assert.deepEqual(params[0], ['m-p1', 'm-p2']);
      return { rows: memberRows.map(r => ({ ...r })) };
    },
  };

  const models = [
    {
      model_id: 'virtual/auto-1-merge-kimi', name: '合并·Kimi K3.2 Flash', series: '', model_multiplier: 1,
      is_auto_system: true, auto_variant: 'merge-kimi',
      auto_system: { variant: 'merge-kimi', members: [{ model_id: 'm-p1' }, { model_id: 'm-p2' }] },
    },
    {
      model_id: 'virtual/auto-1', name: '自动组合', description: '组合描述', is_auto_system: true, auto_variant: 'main',
      auto_system: { variant: 'main', members: [{ model_id: 'm-p1' }] },
    },
  ];

  await enrichAutoMergeLibraryModels(mockDb, models);
  const merged = models[0];
  const combo = models[1];

  assert.equal(merged.is_auto_merge, true);
  assert.equal(merged.display_name, 'Kimi K3.2 Flash');
  assert.equal(merged.name, '合并·Kimi K3.2 Flash', '保留原始合并模型名作为调用名');
  assert.equal(merged.series, 'Kimi');
  assert.equal(merged.upstream_model_id, 'kimi-k3.2-flash');
  assert.equal(merged.model_multiplier, 0.5);
  assert.ok(merged.expected_multiplier > 0, '计算代表成员的期望倍率');
  assert.equal(merged.benchmark_rankings.length, 1);
  assert.equal(merged.test_ok, true);
  assert.equal(merged.test_latency_ms, 1234);
  assert.equal(merged.test_tokens_per_second, 55.5);
  assert.ok(merged.series_icon_url.includes('kimi'), `系列图标指向 Kimi: ${merged.series_icon_url}`);

  assert.equal(combo.is_auto_merge, undefined, '非合并自动组合不标记 is_auto_merge');
  assert.equal(combo.description, '组合描述', '非合并自动组合保留原描述');
  assert.equal(combo.series, undefined);

  // 无成员模型时仍然补齐干净 display_name，不抛错
  const orphan = [{
    model_id: 'virtual/auto-1-merge-gone', name: '合并·已失效模型', is_auto_system: true, auto_variant: 'merge-gone',
    auto_system: { variant: 'merge-gone', members: [] },
  }];
  await enrichAutoMergeLibraryModels(mockDb, orphan);
  assert.equal(orphan[0].display_name, '已失效模型');

  console.log('auto-merge-card enrichment: passed');
}

main().catch(err => { console.error(err); process.exit(1); });
