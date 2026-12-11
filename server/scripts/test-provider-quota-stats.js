'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { parseQuotaQuery, accountScope, publicItem, groupItems, queryProviderQuotaOverview, queryProviderQuotaHistory, queryUsageContribution } = require('../utils/provider-quota-stats');
const { queryMultiDimensionStats } = require('../utils/multi-dimension-stats');

function mockPool(responses) {
  return { calls: [], async query(sql, params) {
    this.calls.push({ sql, params });
    assert.ok(responses.length, 'unexpected database query');
    return { rows: responses.shift() };
  } };
}
const range = { start: '2026-01-01', end: '2026-01-31' };
const sample = { provider_id: 'p1', provider_name: '供应商', account_id: 'a1', label: '账户', kind: 'balance', unit: 'USD', window_key: '', total: '100', used: '20', remaining: '80', used_percent: null, observed_at: '2026-01-20T00:00:00Z', status: 'success', last_attempt_status: 'failed', last_attempt_at: '2026-01-21T00:00:00Z' };

test('额度明细保留设置兼容旧请求，支持0及上限校验', () => {
  const vm = require('node:vm');
  const source = require('./test-support/router-source').read('routes/admin.js');
  const start = source.indexOf('const RETENTION_LIMITS = {');
  const end = source.indexOf("router.get('/retention-config'",start);
  const context = {};
  vm.runInNewContext(source.slice(start,end),context);
  const base = {compress_days:14,purge_days:90,compress_size_gb:0,purge_size_gb:0,agg_enabled:true};
  assert.equal(context.normalizeRetentionPayload(base).providerQuotaDays,undefined);
  assert.equal(context.normalizeRetentionPayload({...base,provider_quota_days:0}).providerQuotaDays,0);
  assert.equal(context.normalizeRetentionPayload({...base,provider_quota_days:3650}).providerQuotaDays,3650);
  for (const value of [-1,3651,1.5,'']) assert.throws(()=>context.normalizeRetentionPayload({...base,provider_quota_days:value}));
});

test('日期与分页严格校验，上海自然日边界', () => {
  for (const query of [{ start: '2026-02-30', end: '2026-03-01' }, { start: '2026-01-01' }, { days: '1x' }, { days: [] }, { limit: 201 }, { page: 0 }, { provider_id: {} }, { start: '2025-01-01', end: '2026-01-01' }]) {
    assert.throws(() => parseQuotaQuery(query), error => error.status === 400);
  }
  assert.equal(parseQuotaQuery({ ...range, limit: '200' }).limit, 200);
});

test('权限使用当前模型授权和逐路径 Team 隐藏判断，账户 ID 不能绕过权限', () => {
  const params = [];
  const sql = accountScope({ provider_id: 'p1', account_id: 'other-account' }, 'user', 7, params);
  assert.match(sql, /EXISTS/);
  assert.match(sql, /vp.enabled = TRUE AND vp.quota_enabled = TRUE/);
  assert.match(sql, /ut.user_id = \$1/);
  assert.match(sql, /ht.id = ut.team_id AND ht.hide_provider_quota = TRUE/);
  assert.match(sql, /a.id::text = \$3/);
  assert.deepEqual(params, [7, 'p1', 'other-account']);
  assert.throws(() => accountScope({}, 'user', null, []));
});

test('类型、单位和窗口不混合汇总；百分比和未知单位不可相加；零与缺失分离', () => {
  const item = publicItem({ ...sample, remaining: 0, used: null, secret: 'never-return', quality: { token: 'never-return' } });
  assert.equal(item.remaining, 0);
  assert.equal(item.used, null);
  assert.equal(item.secret, undefined);
  const groups = groupItems([
    item, { ...item, account_id: 'a2', remaining: 10 },
    { ...item, unit: 'CNY', remaining: 70 },
    { ...item, kind: 'window', unit: 'percent', used_percent: 95 },
    { ...item, unit: 'unknown', remaining: 5 },
    { ...item, window_key: 'other', remaining: 3 }
  ]);
  assert.equal(groups.length, 5);
  assert.equal(groups[0].remaining, 10);
  assert.equal(groups[2].remaining, null);
  assert.equal(groups[3].aggregatable, false);
  assert.ok(groups.every(group => group.used_percent === undefined));
});

test('额度窗口保留脱敏后的可读名称和缓存标记', () => {
  const { normalizeQuotaItems } = require('../utils/provider-quota-history');
  const [item] = normalizeQuotaItems({ unit: 'percent', source: 'passive', periods: [{
    key: 'x-codex-primary-', label: '7 天窗口（缓存） token=example-secret', percent: 0,
  }] });
  const output = publicItem(item);
  assert.equal(output.used_percent, 0);
  assert.equal(output.quality.cached, true);
  assert.equal(output.quality.window_label, '7 天窗口（缓存） [redacted]');
});

test('概览保留失败前有效值，日聚合趋势与独立请求贡献不发生多对多膨胀', async () => {
  const pool = mockPool([
    [{ provider_id: 'p1', date: '2026-01-20', requests: '3', tokens: '100', cost: '2' }],
    [sample, { ...sample, account_id: 'a2', remaining: '30' }],
    [{ ...sample, date: '2026-01-20', sample_count: '2', observed_consumption: '5' },
      { date: null, first_observed_at: '2026-01-01T00:00:00Z' }]
  ]);
  const result = await queryProviderQuotaOverview(pool, range, 'user', 7);
  assert.equal(result.summary.accounts, 2);
  assert.equal(result.summary.failed, 2);
  assert.equal(result.accounts[0].remaining, 80);
  assert.equal(result.accounts[0].status, 'failed');
  assert.equal(result.groups[0].remaining, 110);
  assert.equal(result.groups[0].observed_consumption, 5);
  assert.equal(result.usage_trend[0].requests, 3);
  assert.equal(result.accounts[0].requests, 3);
  assert.equal(result.coverage.samples, 2);
  assert.equal(result.coverage.usage_complete, false);
  assert.match(pool.calls[1].sql, /AT TIME ZONE 'Asia\/Shanghai'/);
  assert.match(pool.calls[1].sql, /provider_quota_daily_agg/);
  assert.match(pool.calls[1].sql, /DISTINCT ON \(candidate.kind, candidate.unit, candidate.window_key\)/);
  assert.equal(result.coverage.started_at, '2026-01-01T00:00:00Z');
  assert.equal(pool.calls.length, 3);
  assert.equal([...pool.calls[2].sql.matchAll(/hide_provider_quota/g)].length, 1);
  assert.match(pool.calls[2].sql, /historical_coverage AS/);
  assert.match(pool.calls[0].sql, /NOT EXISTS \(SELECT 1 FROM provider_usage_archived/);
  assert.doesNotMatch(pool.calls[0].sql, /JOIN provider_quota_observation/);
  assert.match(pool.calls[0].sql, /u.user_id = \$3/);
  assert.match(pool.calls[0].sql, /ut.user_id = \$3/);
  assert.match(pool.calls[0].sql, /FROM provider_quota_account_providers qp WHERE qp.provider_id = u.provider_id/);
  assert.doesNotMatch(pool.calls[0].sql, /usage_message_analysis|\bprovider_quota_accounts\b/);
  assert.deepEqual(pool.calls[0].params, [range.start, range.end, 7]);
});

test('无可见账户时概览不会泄漏请求或趋势', async () => {
  const pool = mockPool([[{ provider_id: 'p1', requests: 3, tokens: 100, cost: 2 }], [], []]);
  const result = await queryProviderQuotaOverview(pool, range, 'user', 7);
  assert.equal(result.accounts.length, 0);
  assert.equal(result.trend.length, 0);
  assert.equal(result.usage_trend.length, 0);
});

test('概览并行启动独立查询，但等待关联贡献和状态筛选确定范围', async () => {
  function controlledExecutor(canParallelize) {
    const queries = [];
    const executor = { queries, query(sql) { return new Promise(resolve => queries.push({ sql, resolve })); } };
    return canParallelize ? { ...executor, totalCount: 0, connect() {} } : executor;
  }

  const independent = controlledExecutor(true);
  const overview = queryProviderQuotaOverview(independent, range);
  assert.equal(independent.queries.length, 3);
  for (const query of independent.queries) query.resolve({ rows: [] });
  await overview;

  const filtered = controlledExecutor(true);
  const pending = queryProviderQuotaOverview(filtered, { ...range, status: 'failed', model_id: 'm1' });
  assert.equal(filtered.queries.length, 1);
  filtered.queries[0].resolve({ rows: [{ provider_id: 'p1', requests: '1', tokens: '2', cost: '3' }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(filtered.queries.length, 2);
  assert.match(filtered.queries[1].sql, /eligible_mappings AS/);
  filtered.queries[1].resolve({ rows: [sample] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(filtered.queries.length, 3);
  assert.match(filtered.queries[2].sql, /historical_coverage AS/);
  filtered.queries[2].resolve({ rows: [] });
  assert.equal((await pending).accounts.length, 1);

  const singleConnection = controlledExecutor(false);
  const serial = queryProviderQuotaOverview(singleConnection, range);
  for (const expectedCount of [1, 2, 3]) {
    assert.equal(singleConnection.queries.length, expectedCount);
    singleConnection.queries.at(-1).resolve({ rows: [] });
    await new Promise(resolve => setImmediate(resolve));
  }
  await serial;

  const denied = mockPool([]);
  await assert.rejects(queryProviderQuotaOverview(denied, { ...range, user_id: 2 }, 'user', 7), /无效的用户关联筛选/);
  assert.deepEqual(denied.calls, []);
});

test('概览按账户去重各状态，最新观测只取贡献筛选后的账户行', async () => {
  const now = Date.now();
  const time = hours => new Date(now - hours * 3600000).toISOString();
  const query = { start: time(72).slice(0, 10), end: time(0).slice(0, 10), model_id: 'm1' };
  const latest = [
    { ...sample, observed_at: time(6), last_attempt_status: 'failed', remaining: 0 },
    { ...sample, observed_at: time(3), last_attempt_status: 'partial', used_percent: 95 },
    { ...sample, account_id: 'a2', observed_at: time(36), last_attempt_status: 'success' },
  ];
  const usage = [{ provider_id: 'p1', date: query.end, requests: '1', tokens: '2', cost: '3' }];
  const result = await queryProviderQuotaOverview(mockPool([usage, latest, []]), query);
  assert.deepEqual(result.summary, { accounts: 2, providers: 1, success: 1, failed: 1, stale: 2, low: 1 });
  assert.equal(result.coverage.last_observed_at, time(3));
  assert.deepEqual(result.accounts.map(row => row.account_id), ['a1', 'a1', 'a2']);
});

test('趋势分组保留供应商展示行，覆盖统计按账户日期去重', async () => {
  const first = { ...sample, date: '2026-01-20', observed_at: '2026-01-20T00:00:00Z', sample_count: '2', observed_consumption: '100' };
  const monthly = { ...sample, account_id: 'monthly', kind: 'window', unit: 'percent', window_key: 'month' };
  const withoutConsumption = { ...sample, account_id: 'eur', unit: 'EUR' };
  const daily = [
    first, { ...first, sample_count: '99' },
    { ...first, provider_id: 'p2', sample_count: '3', observed_consumption: '0' },
    { ...monthly, date: '2026-01-20', sample_count: '6', observed_consumption: '50' },
    { ...withoutConsumption, date: '2026-01-20', observed_consumption: null },
    { ...first, date: '2026-01-22', observed_at: '2026-01-22T00:00:00Z', sample_count: '4', observed_consumption: null, quality: { last_event: 'gap' } },
    { ...first, date: '2026-01-24', observed_at: '2026-01-24T00:00:00Z', sample_count: '5', observed_consumption: '0' }
  ];
  const result = await queryProviderQuotaOverview(mockPool([[], [sample, monthly, withoutConsumption], daily]), range);
  assert.equal(result.trend.length, 6);
  assert.equal(result.coverage.samples, 18);
  assert.equal(result.coverage.gaps, 2);
  assert.deepEqual(result.groups.map(group => [group.unit, group.observed_consumption]), [['USD', 0], ['percent', null], ['EUR', null]]);
});

test('交错的日趋势独立计算各序列间隔，并使用当天去重后的观测时间', async () => {
  const day = (account_id, date, observed_at, extra) => ({ ...sample, account_id, date, observed_at, ...extra });
  const daily = [
    day('a1', '2026-01-20', '2026-01-20T00:00:00Z'),
    day('a1', '2026-01-20', '2026-01-20T10:00:00Z', { provider_id: 'p2' }),
    day('a2', '2026-01-20', '2026-01-20T08:00:00Z'),
    day('a1', '2026-01-21', '2026-01-21T18:00:00Z', { first_observed_at: '2026-01-21T10:00:00Z', sample_count: 12 }),
    day('a2', '2026-01-21', '2026-01-21T09:00:00Z', { sample_count: 2 }),
    day('a1', '2026-01-21', '2026-01-21T18:00:00Z', { provider_id: 'p2', first_observed_at: '2026-01-21T10:00:00Z', sample_count: 3 }),
    day('a1', '2026-01-21', '2026-01-21T18:00:00Z', { provider_id: 'p2', sample_count: 99 }),
  ];
  const result = await queryProviderQuotaOverview(mockPool([[], [sample], daily]), range);
  assert.equal(result.coverage.gaps, 1);
  assert.equal(result.coverage.samples, 5);
  assert.deepEqual(result.trend.map(row => [row.date, row.account_id, row.provider_id, row.sample_count]), [
    ['2026-01-20', 'a1', 'p1', undefined],
    ['2026-01-20', 'a1', 'p2', undefined],
    ['2026-01-20', 'a2', 'p1', undefined],
    ['2026-01-21', 'a1', 'p1', 12],
    ['2026-01-21', 'a2', 'p1', 2],
    ['2026-01-21', 'a1', 'p2', 3],
  ]);
});

test('供应商用量在多个账户间复用，但趋势只返回可见供应商的原始日期行', async () => {
  const latest = [sample, { ...sample, account_id: 'a2', window_key: 'monthly' }, { ...sample, account_id: 'a3', provider_id: 'p2' }];
  const usage = [
    { provider_id: 'p1', date: '2026-01-20', requests: '3', tokens: '10', cost: '0.25' },
    { provider_id: 'p1', date: '2026-01-21', requests: '2', tokens: '20', cost: '0.50' },
    { provider_id: 'p3', date: '2026-01-21', requests: '99', tokens: '99', cost: '99' }
  ];
  const overview = await queryProviderQuotaOverview(mockPool([usage, latest, []]), range);
  const metrics = ({ requests, tokens, cost }) => ({ requests, tokens, cost });
  assert.deepEqual(overview.accounts.map(metrics), [
    { requests: 5, tokens: 30, cost: 0.75 }, { requests: 5, tokens: 30, cost: 0.75 }, { requests: 0, tokens: 0, cost: 0 }
  ]);
  assert.deepEqual(overview.usage_trend.map(row => [row.date, row.requests]), [['2026-01-20', 3], ['2026-01-21', 2]]);

  const filtered = await queryProviderQuotaOverview(mockPool([usage, latest.slice(0, 2), []]), { ...range, model_id: 'model' });
  assert.deepEqual(filtered.accounts.map(row => row.account_id), ['a1', 'a2']);
  assert.deepEqual(filtered.usage_trend, overview.usage_trend);
});

test('历史分页使用同一权限和筛选，不返回错误详情、凭据或原始响应', async () => {
  const pool = mockPool([[{ ...sample, matched_total: '123', observation_id: 'obs1', error: 'secret', token: 'secret', raw_response: 'secret' }]]);
  const result = await queryProviderQuotaHistory(pool, { ...range, page: 2, limit: 10, account_id: 'a1', window_key: 'month', status: 'failed' }, 'user', 9);
  assert.equal(result.total, 123);
  assert.equal(result.page, 2);
  assert.equal(result.limit, 10);
  assert.equal(result.rows[0].error, undefined);
  assert.equal(result.rows[0].token, undefined);
  assert.equal(result.rows[0].raw_response, undefined);
  assert.equal(result.rows[0].matched_total, undefined);
  assert.equal(result.rows[0].total, 100);
  assert.equal(result.rows[0].observation_id, 'obs1');
  assert.equal(pool.calls.length, 1);
  const { sql, params } = pool.calls[0];
  assert.deepEqual(params, [range.start, range.end, 9, 'a1', 'month', 'failed', 10, 10]);
  assert.match(sql, /COUNT\(\*\) AS matched_total FROM matched/);
  assert.equal([...sql.matchAll(/hide_provider_quota/g)].length, 1);
  assert.equal([...sql.matchAll(/a\.id::text = \$4/g)].length, 1);
  assert.match(sql, /WITH matched AS MATERIALIZED \(\s*SELECT o\.id AS observation_id,i\.id AS item_id,o\.checked_at,i\.kind,i\.unit,i\.window_key/);
  assert.match(sql, /FROM matched ORDER BY checked_at DESC,observation_id DESC,kind,unit,window_key\s+LIMIT \$7 OFFSET \$8/);
  assert.match(sql, /LEFT JOIN provider_quota_observation_items i ON i\.id=page_keys\.item_id/);
  assert.match(sql, /page_rows.checked_at DESC, page_rows.observation_id DESC, page_rows.kind, page_rows.unit, page_rows.window_key/);
});

test('历史分页保留总数但不返回空页占位行', async () => {
  const pool = mockPool([[{ matched_total: '123', observation_id: null }]]);
  assert.deepEqual(await queryProviderQuotaHistory(pool, { ...range, page: 10 }), {
    rows: [], total: 123, page: 10, limit: 50,
  });
});

test('请求关联的筛选从长期源读取，不通过当前模型推断历史供应商', async () => {
  const pool = mockPool([[]]);
  await queryUsageContribution(pool, parseQuotaQuery({ ...range, model_id: 'm1', team_id: '2', workspace_path: 'project', api_key_id: '5' }), 'admin');
  const { sql, params } = pool.calls[0];
  assert.match(sql, /provider_usage_daily_agg/);
  assert.match(sql, /SUM\(u.request_count\)/);
  assert.match(sql, /model_id = \$3::text.*api_key_id = \$4::int/);
  assert.match(sql, /u.model_id = \$3::text/);
  assert.match(sql, /u.api_key_id = \$4::int/);
  assert.match(sql, /workspace_path = \$6::text/);
  assert.match(sql, /NULLIF\(TRIM\(analysis\.workspace_path\), ''\) = \$6::text/);
  assert.match(sql, /LEFT JOIN usage_message_analysis analysis ON analysis\.usage_id = u\.id/);
  assert.deepEqual(params, ['2026-01-01', '2026-01-31', 'm1', '5', '2', 'project']);
});

test('多维额度拒绝不支持的维度和跨账户使用率组合', async () => {
  const pool = mockPool([]);
  for (const query of [
    { data_source: 'quota', dimensions: 'user' },
    { data_source: 'quota', dimensions: 'provider', metric: 'used_percent' },
    { data_source: 'quota', dimensions: 'account', metric: 'cost' },
    { data_source: 'unknown' }
  ]) await assert.rejects(queryMultiDimensionStats(pool, query, 'admin'), error => error.status === 400);
  assert.equal(pool.calls.length, 0);
});

test('多维请求默认响应兼容，关联分析单独返回去重账户面板', async () => {
  const row = { value_0: 'm1', name_0: '模型', requests: 2, tokens: 10, cost: '1' };
  const basePool = mockPool([[row]]);
  const base = await queryMultiDimensionStats(basePool, {}, 'user', 7);
  assert.deepEqual(base, { dimensions: ['model'], metric: 'requests', rows: [{ labels: ['模型'], values: ['m1'], requests: 2, tokens: 10, cost: 1 }] });
  const pool = mockPool([[row], [], [sample], []]);
  const result = await queryMultiDimensionStats(pool, { ...range, data_source: 'association', provider_id: 'p1' }, 'user', 7);
  assert.equal(result.rows[0].requests, 2);
  assert.equal(result.provider_quota.accounts.length, 1);
  assert.equal(result.quota_context, 'independent_provider_accounts_not_additive');
  assert.match(pool.calls[0].sql, /u.provider_id = \$4/);
});

test('管理员和用户路由均注册额度与历史入口，固定组合接口保持默认兼容', () => {
  const admin = require('./test-support/router-source').read('routes/admin.js');
  const user = require('./test-support/router-source').read('routes/user.js');
  assert.match(admin, /router.get\('\/stats\/provider-quota', requireAuth, requireProviderManager/);
  assert.match(user, /router.get\('\/stats\/provider-quota\/history', requireAuth, requireProviderAccessContext/);
  assert.match(admin, /req.query.data_source === 'association'/);
  const { buildAdminMultiStatsResponse } = require('../utils/admin-multi-stats-response');
  const rows = [{ provider_id: 'p1' }];
  assert.deepEqual(buildAdminMultiStatsResponse({}, rows, null).combinations, rows);
  const quota = { accounts: [{ provider_id: 'p1', account_id: 'a1' }] };
  assert.deepEqual(buildAdminMultiStatsResponse({}, rows, quota).combinations[0].quota_account_ids, ['a1']);
});

test('多维按选择维度聚合已知单位金额，未知单位与账户使用率不相加', async () => {
  const accounts = [sample, { ...sample, account_id: 'a2', remaining: 30 }, { ...sample, account_id: 'a3', unit: 'unknown', remaining: 7 }, { ...sample, account_id: 'a4', unit: 'unknown', remaining: 8 }];
  const pool = mockPool([[], accounts, []]);
  const result = await queryMultiDimensionStats(pool, { ...range, data_source: 'quota', dimensions: 'provider', metric: 'remaining' }, 'admin');
  assert.equal(result.rows.find(row => row.unit === 'USD').value, 110);
  assert.equal(result.rows.filter(row => row.unit === 'unknown').length, 2);
  assert.equal(result.rows.find(row => row.unit === 'USD').account_ids.length, 2);
  const percentPool = mockPool([[], [{ ...sample, kind: 'window', unit: 'percent', used_percent: 30 }, { ...sample, account_id: 'a2', kind: 'window', unit: 'percent', used_percent: 70 }], []]);
  const percent = await queryMultiDimensionStats(percentPool, { ...range, data_source: 'quota', dimensions: 'provider,account', metric: 'used_percent' }, 'admin');
  assert.equal(percent.rows.length, 2);
  assert.ok(percent.rows.every(row => !row.aggregatable));
});

test('趋势质量白名单、样本与百分点字段完整且敏感字段不返回', () => {
  const item = publicItem({ ...sample, observed_consumption: 3, anomaly_count: 1, sample_count: 5, percent_change: 2,
    quality: { event: 'gap', source: 'passive', precision: 'observation', token: 'secret' } });
  assert.equal(item.sample_count, 5);
  assert.equal(item.percent_change, 2);
  assert.equal(item.quality.event, 'gap');
  assert.equal(item.quality.token, undefined);
});

test('成员额度估算只分摊匹配供应商额度，不把账户级额度复制到每个成员', () => {
  const { buildMemberQuotaEstimate } = require('../utils/multi-dimension-stats');
  const rows = [
    { value_0: 1, name_0: 'Alice', value_1: 'p1', name_1: 'Provider 1', requests: 75, tokens: 750 },
    { value_0: 2, name_0: 'Bob', value_1: 'p1', name_1: 'Provider 1', requests: 25, tokens: 250 },
    { value_0: 1, name_0: 'Alice', value_1: 'p2', name_1: 'Provider 2', requests: 100, tokens: 1000 }
  ];
  const quota = { accounts: [
    { provider_id: 'p1', provider_name: 'Provider 1', account_id: 'a1', kind: 'balance', unit: 'USD', total: 100, used: 40, remaining: 60 },
    { provider_id: 'p2', provider_name: 'Provider 2', account_id: 'a2', kind: 'balance', unit: 'USD', total: 200, used: 100, remaining: 100 },
    { provider_id: 'p1', provider_name: 'Provider 1', account_id: 'a3', kind: 'window', unit: 'percent', window_key: 'five_hour', used_percent: 50 }
  ] };
  const memberOnlyRows = rows.filter(row => row.value_1 === 'p1').map(row => ({ ...row, value_1: row.value_0 === 1 ? 'p1' : 'p1', name_1: 'Provider 1' }));
  const providerTotals = [{ value_0: 'p1', requests: 100 }];
  const result = buildMemberQuotaEstimate(memberOnlyRows, ['user', 'provider'], 'requests', quota, providerTotals);
  const aliceBalance = result.find(row => row.user_id === 1 && row.kind === 'balance' && row.provider_id === 'p1');
  const bobBalance = result.find(row => row.user_id === 2 && row.kind === 'balance' && row.provider_id === 'p1');
  assert.equal(aliceBalance.estimated_value, 30);
  assert.equal(aliceBalance.estimated_percent, 30);
  assert.equal(bobBalance.estimated_value, 10);
  assert.equal(bobBalance.estimated_percent, 10);
  assert.ok(result.every(row => row.provider_id === 'p1'));
  assert.equal(result.find(row => row.user_id === 1 && row.kind === 'window').estimated_percent, 37.5);
  assert.equal(result.find(row => row.user_id === 2 && row.kind === 'window').estimated_percent, 12.5);
  assert.ok(result.every(row => row.method === 'provider_usage_share_estimate'));
  assert.match(result[0].caveat, /不是实际个人额度账单/);
});

test('多维估算内部查询有更高Top条数，不复用图表展示的Top30限制', () => {
  const { buildMemberQuotaEstimate } = require('../utils/multi-dimension-stats');
  const query = fs.readFileSync(path.join(__dirname, '../utils/multi-dimension-stats.js'), 'utf8');
  assert.match(query, /const estimateMode = query\.quota_mode === 'member_estimate' \|\| query\.quota_estimate_internal === 'true'/);
  assert.match(query, /estimateMode && dimensions\.includes\('user'\) \? 10000 : 30/);
  assert.match(query, /ORDER BY 1/);
  assert.match(query, /estimateDimensions\.join\(','\)/);
  assert.match(query, /Promise\.all\(/);
  assert.match(query, /const wantsMemberEstimate/);
  const rows = Array.from({ length: 40 }, (_, index) => ({
    value_0: index + 1, name_0: `成员${index + 1}`, value_1: 'p1', name_1: '供应商', requests: 1
  }));
  const estimates = buildMemberQuotaEstimate(rows, ['user', 'provider'], 'requests', { accounts: [sample] }, [{ value_0: 'p1', requests: 40 }]);
  assert.equal(estimates.length, 40);
});

test('附加额度保持请求SQL、维度和指标不变', async () => {
  const row={value_0:'codex',name_0:'Codex',value_1:'m1',name_1:'模型',requests:2,tokens:123,cost:'1'};
  const original=mockPool([[row]]);
  const base=await queryMultiDimensionStats(original,{...range,dimensions:'source,model',metric:'tokens'},'user',7);
  const enriched=mockPool([[row],[],[sample],[]]);
  const data=await queryMultiDimensionStats(enriched,{...range,dimensions:'source,model',metric:'tokens',include_quota:'true'},'user',7);
  assert.equal(enriched.calls[0].sql,original.calls[0].sql);
  assert.deepEqual(enriched.calls[0].params,original.calls[0].params);
  assert.deepEqual(data.rows,base.rows);
  assert.equal(data.metric,'tokens');
  assert.deepEqual(data.dimensions,['source','model']);
  assert.ok(data.provider_quota);
});
