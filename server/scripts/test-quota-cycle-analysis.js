'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Client } = require('pg');
const crypto = require('node:crypto');
const cycle = require('../utils/quota-cycle-analysis');
const cycleQueries = require('../utils/quota-cycle-queries');
const cycleRules = require('../utils/quota-cycle-rules');
const { buildReport, captureCoverage, filterFacts } = require('../utils/quota-cycle-report');
const { preparePublication, reportBatches } = require('../utils/quota-cycle-publication');
const { readCsvFacts } = require('../utils/quota-cycle-read');
const { prepareAttempt, attemptRelation, createPreservedAttemptReader } = require('../utils/quota-cycle-preserved');
const { ensureQuotaHistorySchema } = require('../utils/provider-quota-history');
const { ensureQuotaCycleSchema } = require('../utils/quota-cycle-schema');
const { listReconciliationSeries, readReconciliationWork, finishReconciliationWork } = require('../utils/quota-cycle-work');
const { readLatestSeriesSamples, saveObservationSample } = require('../utils/quota-cycle-samples');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

test('原周期入口继续导出独立查询与建表模块的公开接口', () => {
  assert.equal(cycle.ensureQuotaCycleSchema, ensureQuotaCycleSchema);
  assert.equal(cycle.percent, cycleRules.percent);
  assert.equal(cycle.classify, cycleRules.classify);
  for (const name of ['queryQuotaCycles', 'queryQuotaCycle', 'queryQuotaIntervals', 'queryQuotaRequests', 'exportQuotaCycle', 'registerQuotaCycleRoutes']) {
    assert.equal(typeof cycleQueries[name], 'function');
    assert.equal(cycle[name], cycleQueries[name]);
  }
});

test('报告发布复用未变版本，按较新版本裁剪历史，且不修改输入周期', () => {
  const quota = { intervals: 0 };
  const current = { id: 'cycle', state: 'active', version: 12 };
  const previousReport = buildReport({ ...current, version: 11 }, quota, []);
  const unchanged = preparePublication(current, 'reconciliation', [], undefined, { quota, previousVersion: 11, previousReport });
  assert.equal(unchanged.version, 11);
  assert.equal(unchanged.report, null);
  assert.equal(unchanged.cutoff, null);
  assert.equal(current.version, 12);
  const changed = preparePublication(current, 'backfill', [], undefined, {
    quota: { intervals: 1 }, previousVersion: 13, previousReport,
  });
  assert.equal(changed.version, 12);
  assert.equal(changed.report.quota.intervals, 1);
  assert.equal(changed.cutoff, 3);
  assert.deepEqual([...reportBatches(Array(17).fill(current))].map(batch => batch.length), [8, 8, 1]);
});

test('报告发布将当前日期与数据库 JSON 时间比较，且不序列化历史报告', () => {
  const quota = { intervals: 0 };
  const current = { id: 'cycle', version: 12, started_at: new Date('2026-01-01T00:00:00Z'), quality: { samples: 2 } };
  const previousReport = JSON.parse(JSON.stringify(buildReport({ ...current, version: 11 }, quota, [])));
  Object.defineProperty(previousReport, 'toJSON', { value() { assert.fail('历史报告已经是 JSON 数据'); } });
  Object.freeze(previousReport.cycle);
  Object.freeze(previousReport);
  const inputs = { quota, previousVersion: 11, previousReport };
  assert.equal(preparePublication(current, 'reconciliation', [], undefined, inputs).version, 11);
  const changed = preparePublication({ ...current, quality: { samples: 3 } }, 'reconciliation', [], undefined, inputs);
  assert.equal(changed.version, 12);
  assert.equal(changed.report.cycle.quality.samples, 3);
});

test('顺序回补只读取与当前区间重叠的历史请求', () => {
  const snapshot = (attempt_id, started_at, ended_at) => ({ attempt_id, snapshot: { started_at, ended_at } });
  const read = createPreservedAttemptReader([
    snapshot('future', 40, 45), snapshot('before', 1, 10), snapshot('pending', 12, null),
    snapshot('spanning', 8, 22), snapshot('boundary', 20, 30), snapshot('legacy', undefined, 18),
  ]);
  const readIds = (started_at, ended_at) => Array.from(read({ started_at, ended_at }), row => row.attempt_id).sort();
  assert.deepEqual(readIds(10, 20), ['legacy', 'pending', 'spanning']);
  assert.deepEqual(readIds(20, 30), ['boundary', 'pending', 'spanning']);
  assert.deepEqual(readIds(30, 40), ['pending']);
  assert.deepEqual(readIds(40, 50), ['future', 'pending']);
});

test('跨区间归因复用解析结果，并区分未结束、无效和推断的结束时间', () => {
  let conversions = 0;
  const time = milliseconds => ({ valueOf() { conversions++; return milliseconds; } });
  const read = createPreservedAttemptReader([{ attempt_id: 'spanning', snapshot: { started_at: time(10), ended_at: time(30) } }]);
  for (const [start, end] of [[5, 20], [20, 30]]) {
    const [attempt] = read({ started_at: start, ended_at: end });
    assert.equal(attemptRelation(attempt, start, end), 'candidate');
  }
  assert.equal(conversions, 2);
  const relation = snapshot => attemptRelation(prepareAttempt('attempt', snapshot), 10, 30);
  assert.equal(relation({ started_at: 10, ended_at: 30 }), 'certain');
  assert.equal(relation({ started_at: 10, ended_at: 30, termination_quality: { end_time_inferred: true } }), 'candidate');
  assert.equal(relation({ started_at: 10, ended_at: 'invalid' }), 'candidate');
  assert.equal(relation({ started_at: 10, ended_at: null }), 'pending');
  assert.equal(relation({ started_at: 1, ended_at: 10 }), null);
});

test('周期详情使用 UUID 主键比较，无效 ID 不发起查询', async () => {
  const id = 'abcdef00-1234-0000-0000-000000000000';
  const statements = [];
  const db = { async query(sql, params) {
    statements.push({ sql, params });
    return { rows: [] };
  } };
  const isNotFound = error => error.status === 404;
  for (const invalidId of ['invalid', id.toUpperCase(), `${id}\n`, id.replaceAll('-', '')]) {
    await assert.rejects(cycle.queryQuotaCycle(db, invalidId), isNotFound);
  }
  assert.deepEqual(statements, []);
  await assert.rejects(cycle.queryQuotaCycle(db, id), isNotFound);
  assert.equal(statements.length, 1);
  assert.match(statements[0].sql, /c\.id=\$1/);
  assert.deepEqual(statements[0].params, [id]);
});

test('无筛选 CSV 达到安全上限后拒绝，而不是导出截断文件', async () => {
  const id = 'abcdef00-1234-0000-0000-000000000000';
  const db = { async query(sql, params) {
    if (sql.includes('FROM quota_cycles')) return { rows: [{ id, version: 1 }] };
    assert.match(sql, /DISTINCT ON\(attempt_id\) attempt_id,interval_id\s+FROM quota_interval_requests/);
    assert.match(sql, /LIMIT \$2\s*\) SELECT picked\.attempt_id,COALESCE\(\(SELECT jsonb_object_agg/);
    assert.deepEqual(params, [id, 10001]);
    return { rows: Array(10001).fill({ snapshot: {} }) };
  } };
  await assert.rejects(cycle.exportQuotaCycle(db, id, { format: 'csv' }), /CSV导出超过安全上限/);
});

test('CSV 候选页存在不匹配的旧值时继续读取，直到匹配上限', async () => {
  const id = 'abcdef00-1234-0000-0000-000000000000';
  const candidate = (attempt_id, model) => ({ attempt_id, snapshot: { model } });
  const matches = [candidate('second', ['legacy']), candidate('third', 'legacy')];
  const pages = [[candidate('first', 123), matches[0]], [candidate('between', 456)], [matches[1], candidate('fourth', 'legacy')]];
  const reads = [];
  const db = { async query(sql, params) {
    if (pages.length === 3) {
      assert.match(sql, /ORDER BY attempt_id LIMIT \$3/);
    } else {
      assert.match(sql, /attempt_id > \$2/);
      assert.match(sql, /ORDER BY attempt_id LIMIT \$4/);
    }
    reads.push(params);
    return { rows: pages.shift() };
  } };
  assert.deepEqual(await readCsvFacts(db, id, null, { model_id: 'legacy' }, 2), matches);
  assert.deepEqual(reads, [[id, 'legacy', 2], [id, 'second', 'legacy', 1], [id, 'between', 'legacy', 2]]);
});

test('周期数值、变更分类、百分位与未知用量', () => {
  assert.equal(cycle.percent({ kind: 'window', used_percent: 0 }), 0);
  assert.equal(cycle.percent({ kind: 'balance', total: null, remaining: 0 }), null);
  assert.equal(cycle.percent({ kind: 'balance', total: 100, remaining: 0 }), 100);
  assert.equal(cycle.classify({ total: 100, remaining: 20 }, { kind: 'balance', total: 100, remaining: 50 }), 'topup');
  assert.equal(cycle.classify({ total: 100 }, { kind: 'balance', total: 200 }), 'adjustment');
  assert.equal(cycle.classify({}, { quality: { correction: true } }), 'correction');
  assert.equal(cycle.classify({ used_percent: 99 }, { kind: 'window', used_percent: 0 }), 'reset');
  const summary = cycle.summarize([{ attempt_id: '1', relation: 'certain', snapshot: { started_at: '2026-01-01T00:00:00Z', ended_at: '2026-01-01T00:00:01Z', status: 'success', total_tokens: 0 } }]);
  assert.equal(summary.total_tokens, 0);
  assert.equal(summary.points, null);
  assert.equal(summary.latency_ms.p95, 1000);
});

test('周期分类保留事件优先级并区分缺失、空字符串和零', () => {
  const oldReset = '2026-01-02T01:00:00Z';
  const nextReset = '2026-01-02T02:00:00Z';
  const previous = { total: 100, used_percent: 20, resets_at: oldReset };
  const window = { kind: 'window', total: 200, used_percent: 30, resets_at: nextReset, observed_at: oldReset };
  assert.equal(cycleRules.classify(previous, { ...window, quality: { correction: true } }), 'correction');
  assert.equal(cycleRules.classify(previous, window), 'reset');
  assert.equal(cycleRules.classify(previous, { ...window, observed_at: '2026-01-02T00:59:59Z' }), 'adjustment');
  assert.equal(cycleRules.classify({ used_percent: null }, { kind: 'window', used_percent: 0 }), 'unknown');
  assert.equal(cycleRules.classify({ used_percent: 20 }, { kind: 'window', used_percent: null }), 'reset');
  assert.equal(cycleRules.classify({ used_percent: '' }, { kind: 'window', used_percent: 0 }), 'consumption');
  assert.equal(cycleRules.classify({ used_percent: '0' }, { kind: 'window', used_percent: 0 }), 'unchanged');
  assert.equal(cycleRules.classify({ used: null, remaining: 50 }, { kind: 'balance', used: 0, remaining: '50' }), 'unchanged');
  assert.equal(cycleRules.classify({ used: 20 }, { kind: 'balance', remaining: 50 }), 'unknown');
  assert.equal(cycleRules.classify({ used: 20, remaining: 50 }, { kind: 'balance', used: 30, remaining: 60 }), 'topup');
});

test('报告汇总保留空分组、重试去重以及单值和多值延迟百分位', () => {
  const fact = (logical_request_id, ended_at, inferred = false) => ({
    relation: 'certain', snapshot: { logical_request_id, started_at: 1000, ended_at, termination_quality: { end_time_inferred: inferred } },
  });
  const first = fact('same', 1100);
  const retry = fact('same', 1150, true);
  assert.deepEqual(cycle.summarize([]).latency_ms, { p50: null, p95: null, p99: null });
  const single = cycle.summarize([first, retry]);
  assert.equal(single.logical_requests, 1);
  assert.equal(single.retries, 1);
  assert.deepEqual(single.latency_ms, { p50: 100, p95: 100, p99: 100 });
  const multiple = cycle.summarize([first, retry, fact('other', 1300), retry]);
  assert.equal(multiple.logical_requests, 2);
  assert.equal(multiple.retries, 2);
  assert.deepEqual(multiple.latency_ms, { p50: 200, p95: 290, p99: 298 });
  assert.ok(Number.isNaN(cycle.summarize([fact('same', 'invalid')]).latency_ms.p50));
});

test('纯报告计算按模型汇总请求，采样覆盖率仍使用授权范围', () => {
  const samples = [
    { phase: 'baseline', reused: true, normalized_snapshot: { items: [{}] } },
    { phase: 'terminal', quality: { status: 'failed' } },
  ];
  const facts = [
    { attempt_id: 'primary', relation: 'certain', snapshot: { model: 'primary', user_id: 7, status: 'success', points: '0.123456', total_tokens: 5, quota_samples: samples } },
    { attempt_id: 'secondary', relation: 'candidate', snapshot: { model: 'secondary', user_id: 7, status: 'failed', points: '0.654321', total_tokens: 9 } },
  ];
  const selected = filterFacts(facts, { model_id: 'primary' });
  const result = buildReport({ id: 'cycle' }, { intervals: 3 }, selected, { userId: 7, coverage: captureCoverage(facts) });
  assert.equal(result.summary.attempts, 1);
  assert.equal(result.summary.points, '0.123456');
  assert.deepEqual(result.dimensions.model.map(row => [row.key, row.token_share]), [['primary', 1]]);
  assert.equal(result.coverage.missing_samples, 3);
  assert.equal(result.coverage.cached_samples, 1);
  assert.equal(result.coverage.failed_samples, 1);
  assert.equal(result.contribution_scope, 'self');
});

test('报告复用积分转换，保留逐笔舍入、抵消与缺失语义', () => {
  let conversions = 0;
  const halfMicro = { toString() { conversions++; return '0.0000005'; } };
  const facts = [
    ['charged', '1.0000005'], ['charged', halfMicro],
    ['offset', halfMicro], ['offset', '-0.0000005'],
    ['refund', '-0.0000005'], ['zero', 0], ['missing', null], ['missing', undefined],
  ].map(([model, points], index) => ({ attempt_id: String(index), relation: 'certain', snapshot: { model, points } }));
  const { summary, dimensions } = buildReport({ id: 'cycle' }, {}, facts);
  assert.equal(conversions, 1);
  assert.equal(summary.points, '1.000001');
  const byModel = new Map(dimensions.model.map(row => [row.key, [row.points, row.points_share]]));
  assert.deepEqual(byModel.get('charged'), ['1.000002', 1.000002 / 1.000001]);
  assert.deepEqual(byModel.get('offset'), ['0.000000', 0]);
  assert.deepEqual(byModel.get('refund'), ['-0.000001', -0.000001 / 1.000001]);
  assert.deepEqual(byModel.get('zero'), ['0.000000', 0]);
  assert.deepEqual(byModel.get('missing'), [null, 0]);
  assert.equal(dimensions.user[0].points, summary.points);
});

test('单维度报告不读取未请求的分组字段', () => {
  const snapshot = { model: 'primary', status: 'success', total_tokens: 5,
    get user_id() { assert.fail('单维度报告不应计算用户分组'); },
  };
  const report = buildReport({ id: 'cycle' }, {}, [{ attempt_id: 'measured', relation: 'certain', snapshot }], { dimension: 'model' });
  assert.deepEqual(Object.keys(report.dimensions), ['model']);
  assert.equal(report.dimensions.model[0].total_tokens, 5);
});

test('报告总览和各维度共用一次 token 转换，分组并列时保留首次出现顺序', () => {
  let conversions = 0;
  const facts = ['second', 'first', 'second', 'first'].map((model, index) => ({
    attempt_id: `attempt-${index}`, relation: 'certain', snapshot: { model, total_tokens: { valueOf() { conversions++; return 2; } } },
  }));
  const { summary, dimensions } = buildReport({}, {}, facts);
  assert.equal(conversions, facts.length);
  assert.equal(summary.total_tokens, 8);
  assert.deepEqual(dimensions.model.map(group => [group.key, group.total_tokens]), [['second', 4], ['first', 4]]);
  assert.equal(dimensions.user[0].total_tokens, 8);
});

test('报告在各维度复用时间戳解析，保留原时间字段与推断延迟规则', () => {
  let conversions = 0;
  const time = milliseconds => ({ valueOf() { conversions++; return milliseconds; } });
  const start = time(1000);
  const measuredEnd = time(2000);
  const inferredEnd = time(3000);
  const facts = [
    { attempt_id: 'measured', relation: 'certain', snapshot: { started_at: start, ended_at: measuredEnd, model: 'same' } },
    { attempt_id: 'inferred', relation: 'candidate', snapshot: { started_at: start, ended_at: inferredEnd, model: 'same', termination_quality: { end_time_inferred: true } } },
  ];
  const { summary, dimensions } = buildReport({ id: 'cycle' }, {}, facts);
  assert.equal(conversions, 3);
  assert.equal(summary.first_request_at, start);
  assert.equal(summary.last_request_at, inferredEnd);
  assert.equal(summary.throughput_per_second, 1);
  assert.deepEqual(summary.latency_ms, { p50: 1000, p95: 1000, p99: 1000 });
  assert.deepEqual(dimensions.model[0].latency_ms, summary.latency_ms);
});

test('采样覆盖率按阶段计算缺失，按样本计算质量', () => {
  const populated = { items: [{}] };
  const fact = (...quota_samples) => ({ snapshot: { quota_samples } });
  assert.deepEqual(captureCoverage([
    fact({ phase: 'terminal', quality: { status: 'unsupported', post_start_baseline: true } },
      { phase: 'baseline', quality: { status: 'rate_limited', post_start_baseline: true } },
      { phase: 'baseline', reused: true, quality: { cached: true }, normalized_snapshot: populated },
      { phase: 'legacy', reused: true, quality: { status: 'failed' }, normalized_snapshot: populated }),
    fact({ phase: 'terminal', normalized_snapshot: populated }),
  ]), { failed_samples: 1, unsupported_samples: 1, missing_samples: 2, post_start_baselines: 1, cached_samples: 1, gap: true });
});

test('隔离PG：对账收尾按完整序列键读取最早未确认到期时间', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'quota-cycle-due');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  await ensureQuotaCycleSchema(db);
  const account = crypto.randomUUID();
  const otherAccount = crypto.randomUUID();
  const time = second => new Date(Date.UTC(2026, 0, 2, 0, 0, second));
  const series = ['5h', '24h'].map(window_key => ({ account_id: account, kind: 'window', unit: 'percent', window_key }));
  await db.query(`INSERT INTO quota_cycle_series(account_id,kind,unit,window_key,dirty,due_at)
    SELECT $1::uuid,'window','percent',window_key,TRUE,$2::timestamptz FROM unnest($3::text[]) AS windows(window_key)
    UNION ALL SELECT $4,'window','percent','5h',TRUE,$2`,
  [account, time(80), [...series.map(({ window_key }) => window_key), 'unfinished'], otherAccount]);
  await db.query(`INSERT INTO quota_cycle_dirty_attempts(attempt_id,account_id,started_at)
    SELECT gen_random_uuid(),account_id,$2 FROM unnest($1::uuid[]) AS accounts(account_id)`, [[account, otherAccount], time(0)]);
  await db.query(`INSERT INTO quota_cycles(id,account_id,provider_id,kind,unit,window_key,started_at,state,inferred,
      initial_snapshot,final_snapshot,reconciliation_due_at,confirmed_at)
    SELECT gen_random_uuid(),$1,'p','window','percent','5h',$2::timestamptz - second * interval '1 second','complete',FALSE,
      '{}'::jsonb,'{}'::jsonb,$2,$2 FROM generate_series(1,4000) AS history(second)
    UNION ALL
    SELECT gen_random_uuid(), account_id,'p',kind,unit,window_key,$2,state,FALSE,'{}','{}',due_at,confirmed_at
    FROM (VALUES
      ($1,'window','percent','5h','exhausted_pending_reconciliation',$3::timestamptz,NULL::timestamptz),
      ($1,'window','percent','5h','exhausted_pending_reconciliation',$4,NULL),
      ($1,'window','percent','5h','exhausted_pending_reconciliation',$2,$2),
      ($1,'window','percent','5h','invalidated',$2,NULL),
      ($1,'window','percent','24h','exhausted_pending_reconciliation',NULL,NULL),
      ($1,'window','other','5h','exhausted_pending_reconciliation',$2,NULL),
      ($1,'balance','percent','5h','exhausted_pending_reconciliation',$2,NULL),
      ($5::uuid,'window','percent','5h','exhausted_pending_reconciliation',$2,NULL)
    ) AS pending(account_id,kind,unit,window_key,state,due_at,confirmed_at)`, [account, time(0), time(60), time(30), otherAccount]);
  await db.query('ANALYZE quota_cycles; ANALYZE quota_cycle_series');
  let plan;
  await finishReconciliationWork({ async query(sql, params) {
    plan = (await db.query(`EXPLAIN (ANALYZE, BUFFERS OFF, COSTS OFF) ${sql}`, params)).rows.map(row => row['QUERY PLAN']).join('\n');
  } }, series, time(10), [account, otherAccount]);
  assert.match(plan, /Limit .*loops=2\).*\n\s*->\s*Index Only Scan using idx_quota_cycles_series_due/);
  assert.match(plan, /Index Cond: .*account_id.*kind.*unit.*window_key/);
  const { rows } = await db.query(`SELECT window_key,due_at,dirty FROM quota_cycle_series
    WHERE account_id=$1 ORDER BY window_key`, [account]);
  assert.deepEqual(rows, [{ window_key: '24h', due_at: null, dirty: false }, { window_key: '5h', due_at: time(30), dirty: false },
    { window_key: 'unfinished', due_at: time(80), dirty: true }]);
  assert.equal((await db.query('SELECT COUNT(*)::int AS pending FROM quota_cycle_dirty_attempts')).rows[0].pending, 2);
  await finishReconciliationWork(db, [{ ...series[0], window_key: 'unfinished' }], time(10), [account, otherAccount]);
  assert.deepEqual((await db.query('SELECT account_id FROM quota_cycle_dirty_attempts')).rows, [{ account_id: otherAccount }]);
});

test('隔离PG：多窗口、完整/partial、重置充值、修正回补、重叠、保留、权限和导出', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'quota-cycle');
  const db = cluster.track(new Client(cluster.connection));
  await db.connect();
  await cluster.assertIsolation(db);
  const schema = `quota_cycle_${process.pid}`;
  await db.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
  const account = crypto.randomUUID(), account2 = crypto.randomUUID();
  const t = second => new Date(Date.UTC(2026, 0, 2, 0, 0, second)).toISOString();
  const options = { now: t(31), reconciliationSeconds: 60 };
  let projectedLegacyMetadata = false;
  const reconciliationDb = { async query(sql, params) {
    const result = await db.query(sql, params);
    if (sql.includes('FROM live WHERE live.id=request.attempt_id')) {
      for (const { metadata } of result.rows) {
        if (metadata?.model !== 'm') continue;
        assert.equal(metadata.project_id, 'project');
        assert.equal(metadata.source, 'cli');
        assert.equal(Object.hasOwn(metadata, 'extra_payload'), false);
        projectedLegacyMetadata = true;
      }
    }
    return result;
  } };
  async function observe(second, percent, extra = {}, items) {
    const observation = { id: crypto.randomUUID(), account_id: account, provider_id: 'p', observed_at: t(second), status: 'success' };
    const normalized = items || [{ kind: 'window', unit: 'percent', window_key: '5h', used_percent: percent, resets_at: t(3600), ...extra }];
    const result = await cycle.processObservation(db, observation, normalized, options);
    await cycle.reconcileCycles(reconciliationDb, options);
    return { observation, normalized, result };
  }
  try {
    await db.query(`CREATE TABLE providers(id TEXT PRIMARY KEY,enabled BOOLEAN,quota_enabled BOOLEAN);
      CREATE TABLE models(id TEXT PRIMARY KEY,provider TEXT);
      CREATE TABLE teams(id INTEGER PRIMARY KEY,hide_provider_quota BOOLEAN);
      CREATE TABLE user_teams(user_id INTEGER,team_id INTEGER);
      CREATE TABLE team_models(team_id INTEGER,model_id TEXT);
      CREATE TABLE request_attempts(id UUID PRIMARY KEY,account_id UUID,started_at TIMESTAMPTZ,ended_at TIMESTAMPTZ,
        user_id INTEGER,logical_request_id UUID,status TEXT,total_tokens NUMERIC,points NUMERIC,metadata JSONB);
      INSERT INTO providers VALUES('p',TRUE,TRUE);
      INSERT INTO models VALUES('m','p'); INSERT INTO teams VALUES(1,FALSE);
      INSERT INTO user_teams VALUES(1,1); INSERT INTO team_models VALUES(1,'m');`);
    await ensureQuotaHistorySchema(db);
    await ensureQuotaCycleSchema(db);
    await db.query('CREATE INDEX idx_quota_series_work ON quota_cycle_series(due_at) WHERE dirty OR due_at IS NOT NULL');
    await db.query('CREATE INDEX idx_quota_cycle_samples_series ON quota_cycle_samples(account_id,kind,unit,window_key,observed_at)');
    await db.query('CREATE INDEX idx_quota_dirty_attempts_account ON quota_cycle_dirty_attempts(account_id)');
    await cycle.ensureQuotaCycleSchema(db);
    assert.equal((await db.query("SELECT to_regclass('idx_quota_series_work') AS name")).rows[0].name, null);
    assert.equal((await db.query("SELECT to_regclass('idx_quota_cycle_samples_series') AS name")).rows[0].name, null);
    assert.equal((await db.query("SELECT to_regclass('idx_quota_dirty_attempts_account') AS name")).rows[0].name, null);
    await db.query('SET enable_seqscan=off');
    try {
      const plan = await listReconciliationSeries({ query: (sql, params) => db.query(`EXPLAIN ${sql}`, params) }, new Date(t(0)));
      const indexPlans = plan.map(row => row['QUERY PLAN']).join('\n');
      assert.match(indexPlans, /idx_quota_series_dirty/);
      assert.match(indexPlans, /idx_quota_series_clean_due/);
      assert.match(indexPlans, /Index Cond: \(due_at <=/);
      const samplePlan = await readLatestSeriesSamples({ query: (sql, params) => db.query(`EXPLAIN ${sql}`, params) },
        [account, 'window', 'percent', '5h']);
      const sampleNodes = samplePlan.map(row => row['QUERY PLAN']).join('\n');
      assert.match(sampleNodes, /Index Only Scan using idx_quota_cycle_samples_latest/);
      assert.doesNotMatch(sampleNodes, /Sort Key: .*received_at/);
      let progressPlan;
      await saveObservationSample({ async query(sql, params) {
        progressPlan = (await db.query(`EXPLAIN ${sql}`, params)).rows.map(row => row['QUERY PLAN']).join('\n');
        return { rows: [{ series_exists: true }] };
      } }, [account, 'window', 'percent', '5h'], {
        sampleId: crypto.randomUUID(), observationId: 'query-plan', providerId: 'p', observedAt: t(0),
      }, { kind: 'window', unit: 'percent', window_key: '5h', used_percent: 0 });
      assert.match(progressPlan, /Index Scan using idx_quota_cycles_series_latest/);
      assert.match(progressPlan, /Index Cond: .*account_id.*kind.*unit.*window_key/);
      let reconciliationPlan;
      await readReconciliationWork({ async query(sql, params) {
        reconciliationPlan = (await db.query(`EXPLAIN (FORMAT JSON) ${sql}`, params)).rows[0]['QUERY PLAN'][0].Plan;
        return { rows: [] };
      } }, [account, 'window', 'percent', '5h'], { request_dirty: false }, []);
      const aggregate = reconciliationPlan.Plans.find(node => node['Node Type'] === 'Aggregate');
      assert.ok(aggregate, '区间聚合应直接使用待归因区间索引');
      assert.match(JSON.stringify(aggregate), /idx_quota_intervals_pending_link/);
      assert.doesNotMatch(JSON.stringify(reconciliationPlan), /quota_cycle_dirty_attempts/);
      let dirtyAttemptPlan;
      await readReconciliationWork({ async query(sql, params) {
        dirtyAttemptPlan = (await db.query(`EXPLAIN ${sql}`, params)).rows.map(row => row['QUERY PLAN']).join('\n');
        return { rows: [] };
      } }, [account, 'window', 'percent', '5h'], { request_dirty: true, has_dirty_attempts: true }, []);
      const timeIndexConditions = /(?:using|on) idx_quota_dirty_attempts_account_start[^\n]*\n\s*Index Cond: (.*)/g;
      const conditions = [...dirtyAttemptPlan.matchAll(timeIndexConditions)].map(match => match[1]).join('\n');
      assert.match(conditions, /account_id.*started_at <= COALESCE\(c\.ended_at/);
      assert.match(conditions, /account_id.*started_at < i\.ended_at/);
    } finally {
      await db.query('RESET enable_seqscan');
    }
    await db.query(`INSERT INTO provider_quota_accounts(id,identity,provider_id,label,scope) VALUES($1,'a','p','账户','upstream_key'),($2,'b','p','账户2','upstream_key');
    `, [account, account2]);
    await db.query(`INSERT INTO provider_quota_account_providers(account_id,provider_id) VALUES($1,'p'),($2,'p')`, [account, account2]);
    const first = await observe(0, 0);
    const repeated = await cycle.processObservation(db, first.observation, first.normalized, options);
    assert.equal(repeated.cycles.length, 0);
    assert.deepEqual((await db.query('SELECT dirty,rebuild_required FROM quota_cycle_series WHERE account_id=$1', [account])).rows,
      [{ dirty: false, rebuild_required: false }]);
    const a = crypto.randomUUID(), b = crypto.randomUUID(), c = crypto.randomUUID();
    await db.query(`INSERT INTO request_attempts VALUES
      ($1,$4,$5,$6,1,$1,'success',10,2,'{"model":"m","source":"cli","project_id":"project","api_key_id":1,"session_id":"s","extra_payload":"unused"}'),
      ($2,$4,$5,$7,2,$2,'failed',100,20,'{}'),
      ($3,$4,$8,$9,1,$3,'success',5,1,'{}')`, [a, b, c, account, t(1), t(8), t(24), t(18), t(28)]);
    await observe(5, 0);
    await observe(10, 40);
    const { rows: extended } = await db.query(`SELECT started_at,ended_at,event FROM quota_change_intervals
      WHERE cycle_id=$1 ORDER BY sequence`, [first.result.cycles[0]]);
    assert.deepEqual(extended, [{ started_at: new Date(t(0)), ended_at: new Date(t(10)), event: 'consumption' }]);
    await observe(20, 100);
    assert.ok(projectedLegacyMetadata, '旧版元数据回退必须经过实际查询');
    const range = { start: '2026-01-01', end: '2026-01-03' };
    const list = await cycle.queryQuotaCycles(db, range);
    assert.equal(list.total, 1);
    const id = list.rows[0].id;
    assert.equal(list.rows[0].state, 'exhausted_pending_reconciliation');
    const readSeriesDue = async () => (await db.query(`SELECT due_at FROM quota_cycle_series
      WHERE account_id=$1 AND kind='window' AND unit='percent' AND window_key='5h'`, [account])).rows[0].due_at;
    assert.equal((await readSeriesDue()).toISOString(), t(80));
    const report = await cycle.queryQuotaCycle(db, id, range);
    assert.equal(report.summary.attempts, 3);
    assert.equal(report.summary.certain, 1);
    assert.equal(report.summary.candidate, 2);
    assert.equal(report.summary.total_tokens, 115);
    const self = await cycle.queryQuotaCycle(db, id, range, 'user', 1);
    assert.equal(self.summary.attempts, 2);
    assert.equal(self.summary.total_tokens, 15);
    assert.equal(self.dimensions.user.length, 1);
    assert.equal(self.dimensions.model.find(row => row.key === 'm').attempts, 1);
    const modelOnly = await cycle.queryQuotaCycle(db, id, { ...range, dimension: 'model' }, 'user', 1);
    assert.deepEqual(modelOnly.dimensions, { model: self.dimensions.model });
    assert.deepEqual(modelOnly.summary, self.summary);
    assert.deepEqual(modelOnly.coverage, self.coverage);
    assert.equal(self.versions, undefined);
    await assert.rejects(cycle.queryQuotaCycle(db, id, { ...range, user_id: '2' }, 'user', 1), /无效/);
    const intervals = await cycle.queryQuotaIntervals(db, id, range, 'user', 1);
    assert.equal(intervals.rows[0].started_at.toISOString(), t(0));
    assert.equal(intervals.rows[0].quality.candidate, undefined);
    assert.equal(intervals.rows[0].summary.total_tokens, 10);
    const requests = await cycle.queryQuotaRequests(db, id, { ...range, limit: '1', page: '2' }, 'user', 1);
    assert.equal(requests.total, 2);
    assert.equal(requests.rows.length, 1);
    assert.deepEqual(requests.rows[0].samples, requests.rows[0].snapshot.quota_samples ?? []);
    const reads = [];
    const measured = { async query(sql, params) {
      reads.push({ sql, params });
      const result = await db.query(sql, params);
      if (sql.includes('jsonb_object_agg(field.key')) {
        for (const { snapshot } of result.rows) {
          assert.equal(Object.hasOwn(snapshot, 'quota_samples'), false);
          assert.equal(Object.hasOwn(snapshot, 'termination_quality'), false);
        }
      }
      return result;
    } };
    const csv = await cycle.exportQuotaCycle(measured, id, { ...range, format: 'csv' }, 'user', 1);
    assert.ok(!csv.includes(b));
    assert.ok(reads.every(({ sql }) => !sql.includes('SUM(observed_consumption)')), 'CSV 不应查询报告汇总');
    assert.match(reads[1].sql, /LIMIT \$3/);
    assert.deepEqual(reads[1].params, [id, '1', 10001]);
    reads.length = 0;
    const filteredCsv = await cycle.exportQuotaCycle(measured, id, { ...range, format: 'csv', model_id: 'm' }, 'user', 1);
    assert.ok(filteredCsv.includes(a));
    assert.ok(!filteredCsv.includes(c));
    assert.match(reads[1].sql, /JOIN quota_interval_requests detail USING \(interval_id,attempt_id\)\s+WHERE/);
    assert.match(reads[1].sql, /LIMIT \$4/);
    assert.deepEqual(reads[1].params, [id, '1', 'm', 10001]);
    const duplicate = crypto.randomUUID();
    await db.query(`INSERT INTO quota_interval_requests(interval_id,attempt_id,cycle_id,relation,snapshot,version)
      VALUES ($1,$3,$4,'certain','{"user_id":1,"model":["preferred"]}',1),
             ($2,$3,$4,'candidate','{"user_id":1,"model":"older"}',2)`,
    [intervals.rows[0].id, intervals.rows[1].id, duplicate, id]);
    try {
      const preferred = await cycle.exportQuotaCycle(db, id, { ...range, format: 'csv', model_id: 'preferred' }, 'user', 1);
      const older = await cycle.exportQuotaCycle(db, id, { ...range, format: 'csv', model_id: 'older' }, 'user', 1);
      assert.ok(preferred.includes(duplicate));
      assert.ok(!older.includes(duplicate), '筛选不应复活优先级较低的快照');
      const preferredReport = await cycle.queryQuotaCycle(db, id, { ...range, model_id: 'preferred' }, 'user', 1);
      const olderReport = await cycle.queryQuotaCycle(db, id, { ...range, model_id: 'older' }, 'user', 1);
      assert.equal(preferredReport.summary.attempts, 1, '报告应保留旧版数组筛选值');
      assert.equal(olderReport.summary.attempts, 0, '报告应先择优再筛选');
      assert.deepEqual(olderReport.coverage, preferredReport.coverage);
      const unfilteredPage = await cycle.queryQuotaRequests(db, id, range, 'user', 1);
      assert.equal(unfilteredPage.rows.find(row => row.attempt_id === duplicate).relation, 'certain');
      const filteredPage = await cycle.queryQuotaRequests(db, id, { ...range, model_id: 'older' }, 'user', 1);
      assert.equal(filteredPage.rows.find(row => row.attempt_id === duplicate).relation, 'candidate');
    } finally {
      await db.query('DELETE FROM quota_interval_requests WHERE attempt_id=$1', [duplicate]);
    }
    const exported = await cycle.exportQuotaCycle(db, id, range, 'user', 1);
    assert.ok(exported.requests.rows.every(row => Object.hasOwn(row.snapshot, 'quota_samples') &&
      Object.hasOwn(row.snapshot, 'termination_quality')), 'JSON 导出仍应保留完整快照');
    const orderedIds = exported.requests.rows.map(row => row.attempt_id);
    assert.deepEqual(orderedIds, [...orderedIds].sort());
    assert.deepEqual(csv.split('\n').slice(1).map(line => line.split(',')[0]), orderedIds.map(attemptId => `"${attemptId}"`));
    const resumed = await cycle.exportQuotaCycle(db, id, { ...range, cursor: '1', expected_version: exported.export.version }, 'user', 1);
    assert.deepEqual(resumed.requests.rows.map(row => row.attempt_id), orderedIds.slice(1));
    assert.deepEqual(resumed.summary, exported.summary);
    assert.deepEqual(resumed.export, { ...exported.export, complete: true, next_cursor: null });
    reads.length = 0;
    await assert.rejects(cycle.exportQuotaCycle(measured, id, {
      ...range, format: 'csv', cursor: '1', expected_version: exported.export.version,
    }, 'user', 1), /CSV导出超过安全上限/);
    assert.equal(reads.length, 1, 'CSV 游标应在读取请求明细前拒绝');
    await cycle.reconcileCycles(db, { now: t(100), reconciliationSeconds: 60 });
    assert.equal((await cycle.queryQuotaCycle(db, id, range)).cycle.state, 'partial', '无前后采集不能complete');
    assert.equal(await readSeriesDue(), null, '确认周期后应清除已消费的到期时间');
    const stableVersion = (await cycle.queryQuotaCycle(db, id, range)).cycle.version;
    const storedRows = async () => (await db.query(`SELECT 'cycle' AS kind,id::text AS key,ctid::text,version FROM quota_cycles WHERE id=$1
      UNION ALL SELECT 'interval',id::text,ctid::text,version FROM quota_change_intervals WHERE cycle_id=$1
      UNION ALL SELECT 'request',interval_id::text||':'||attempt_id::text,ctid::text,version FROM quota_interval_requests WHERE cycle_id=$1
      ORDER BY kind,key`, [id])).rows;
    const reconcileAgain = async second => {
      await db.query('UPDATE quota_cycle_series SET dirty=TRUE WHERE account_id=$1 AND window_key=$2', [account, '5h']);
      assert.equal((await cycle.reconcileCycles(db, { now: t(second), reconciliationSeconds: 60 })).reconciled, 1);
    };
    await reconcileAgain(110);
    const before = await storedRows();
    assert.equal(new Set(before.map(row => row.kind)).size, 3);
    assert.ok(before.every(row => row.version === stableVersion), '旧关联版本仍需同步');
    await reconcileAgain(111);
    assert.equal((await cycle.queryQuotaCycle(db, id, range)).cycle.version, stableVersion, '重复对账不得发布重复版本');
    assert.deepEqual(await storedRows(), before, '报告无变化时不应重写周期、区间或请求关联');
    const versions = (await cycle.queryQuotaCycle(db, id, range)).versions;
    assert.ok(versions.length >= 3);
    const old = await cycle.queryQuotaCycle(db, id, { ...range, version: '1' });
    assert.equal(old.cycle.state, 'active');
    await db.query('DELETE FROM request_attempts; DELETE FROM provider_quota_observations');
    await cycle.reconcileCycles(db, { now: t(120), reconciliationSeconds: 60 });
    assert.equal((await cycle.queryQuotaCycle(db, id, range)).summary.total_tokens, 115);
    await observe(30, 0, { resets_at: t(7200) });
    const reset = await cycle.queryQuotaCycles(db, range);
    assert.equal(reset.total, 2);
    assert.equal(reset.rows[0].started_at.toISOString(), t(30));
    const listReads = [];
    const listDb = { query(sql, params) { listReads.push(sql); return db.query(sql, params); } };
    const listQuery = { ...range, limit: '1', provider_id: 'p', account_id: account, kind: 'window', window_key: '5h' };
    const secondPage = await cycle.queryQuotaCycles(listDb, { ...listQuery, page: '2' }, 'user', 1);
    assert.deepEqual(secondPage, { rows: [reset.rows[1]], total: 2, page: 2, limit: 1 });
    assert.equal(listReads.length, 1);
    const pastEnd = await cycle.queryQuotaCycles(db, { ...listQuery, page: '3' }, 'user', 1);
    assert.deepEqual(pastEnd, { rows: [], total: 2, page: 3, limit: 1 });
    const noMatches = await cycle.queryQuotaCycles(db, { ...listQuery, provider_id: 'missing' }, 'user', 1);
    assert.deepEqual(noMatches, { rows: [], total: 0, page: 1, limit: 1 });
    await observe(40, 99, { resets_at: t(7200) });
    await observe(50, 0, { resets_at: t(10800) });
    const closed = (await cycle.queryQuotaCycles(db, range)).rows.find(row => row.started_at.toISOString() === t(30));
    assert.equal(closed.state, 'reset_before_exhaustion');
    await observe(45, 80, { resets_at: t(7200) });
    const corrected = await observe(45, 85, { resets_at: t(7200), quality: { correction: true } });
    assert.ok((await cycle.queryQuotaCycle(db, closed.id, range)).versions.some(v => v.reason === 'backfill'));
    assert.ok((await cycle.queryQuotaCycle(db, closed.id, range)).cycle.quality.correction);
    const correctedIntervals = (await cycle.queryQuotaIntervals(db, closed.id, range)).rows.filter(row => row.ended_at.toISOString() === t(45));
    assert.deepEqual(correctedIntervals.map(row => row.after_snapshot.observation_id), [corrected.observation.id]);
    assert.equal(correctedIntervals[0].after_snapshot.used_percent, 85);
    await cycle.processObservation(db, { id: crypto.randomUUID(), account_id: account2, provider_id: 'p', observed_at: t(0) },
      [{ kind: 'window', unit: 'percent', window_key: 'weekly', used_percent: 40 }], options);
    const partial = (await cycle.queryQuotaCycles(db, range)).rows.find(row => row.account_id === account2);
    assert.equal(partial.state, 'partial');
    await cycle.processObservation(db, { id: crypto.randomUUID(), account_id: account2, provider_id: 'p', observed_at: t(20) },
      [{ kind: 'window', unit: 'percent', window_key: 'weekly', used_percent: 100 }], options);
    await cycle.reconcileCycles(db, { now: t(120) });
    assert.equal((await cycle.queryQuotaCycle(db, partial.id, range)).cycle.state, 'partial');
    const observationStatements = [];
    const observationDb = { query(sql, params) { observationStatements.push(sql); return db.query(sql, params); } };
    for (const [windowKey, percentages] of [['initial-exhaustion', [100]], ['incremental-exhaustion', [0, 100, 100]]]) {
      let cycleId;
      for (const [index, usedPercent] of percentages.entries()) {
        observationStatements.length = 0;
        const result = await cycle.processObservation(observationDb,
          { id: crypto.randomUUID(), account_id: account2, provider_id: 'p', observed_at: t(130 + index), status: 'partial' },
          [{ kind: 'window', unit: 'percent', window_key: windowKey, used_percent: usedPercent }], options);
        [cycleId] = result.cycles;
        assert.equal(observationStatements.filter(sql => /(?:INSERT INTO|UPDATE) quota_cycles/.test(sql)).length, 1);
        assert.ok(observationStatements.every(sql => !sql.startsWith('SELECT * FROM quota_cycles WHERE id=')));
      }
      const { rows: [stored] } = await db.query('SELECT state,quality,exhausted_at,reconciliation_due_at FROM quota_cycles WHERE id=$1', [cycleId]);
      const exhaustedSecond = percentages.length === 1 ? 130 : 131;
      assert.equal(stored.state, 'exhausted_pending_reconciliation');
      assert.equal(stored.quality.partial_observation, true);
      assert.equal(stored.quality.gap, true);
      assert.equal(stored.quality.samples, percentages.length);
      assert.equal(stored.exhausted_at.toISOString(), t(exhaustedSecond));
      assert.equal(stored.reconciliation_due_at.toISOString(), t(exhaustedSecond + 60));
    }
    await observe(60, null, {}, [{ kind: 'balance', unit: 'USD', window_key: '', total: 100, used: 0, remaining: 100 }]);
    await observe(70, null, {}, [{ kind: 'balance', unit: 'USD', window_key: '', total: 100, used: 10, remaining: 90 }]);
    await observe(80, null, {}, [{ kind: 'balance', unit: 'USD', window_key: '', total: 100, used: 5, remaining: 95 }]);
    await observe(90, null, {}, [{ kind: 'balance', unit: 'USD', window_key: '', total: 200, used: 5, remaining: 195 }]);
    const adjusted = (await cycle.queryQuotaCycles(db, range)).rows.filter(row => row.kind === 'balance' && row.state === 'adjusted');
    assert.equal(adjusted.length, 2);
    assert.ok((await cycle.queryQuotaIntervals(db, adjusted[0].id, range)).rows.some(row => ['topup', 'adjustment'].includes(row.event)));
    const observeBalance = (second, remaining) => observe(second, null, {}, [{ kind: 'balance', unit: 'EUR', total: 100, remaining }]);
    const readConsumption = async () => (await db.query(`SELECT i.observed_consumption,i.percent_change FROM quota_change_intervals i
      JOIN quota_cycles c ON c.id=i.cycle_id WHERE c.account_id=$1 AND c.unit='EUR' ORDER BY i.sequence`, [account])).rows;
    await observeBalance(100, '100.00');
    await observeBalance(120, '79.75');
    assert.deepEqual(await readConsumption(), [{ observed_consumption: '20.25', percent_change: null }]);
    const staleInterval = crypto.randomUUID();
    await db.query(`INSERT INTO quota_change_intervals(id,cycle_id,sequence,started_at,ended_at,event,before_snapshot,after_snapshot,version)
      SELECT $1,id,99,$2,$3,'unchanged','{}','{}',version FROM quota_cycles WHERE account_id=$4 AND unit='EUR'`,
    [staleInterval, t(120), t(121), account]);
    await db.query(`INSERT INTO quota_interval_requests(interval_id,attempt_id,cycle_id,relation,snapshot,version)
      SELECT id,$2,cycle_id,'pending',jsonb_build_object('started_at',$3::text),version FROM quota_change_intervals WHERE id=$1`,
    [staleInterval, crypto.randomUUID(), t(120)]);
    await observeBalance(110, '90.50');
    assert.deepEqual(await readConsumption(), [
      { observed_consumption: '9.50', percent_change: null },
      { observed_consumption: '10.75', percent_change: null },
    ]);
    assert.equal((await db.query('SELECT 1 FROM quota_interval_requests WHERE interval_id=$1', [staleInterval])).rowCount, 0);
    const { rows: [rebuilt] } = await db.query("SELECT id,quality FROM quota_cycles WHERE account_id=$1 AND unit='EUR'", [account]);
    assert.equal(rebuilt.quality.pending_requests, 0, '已裁掉的区间不得污染回补周期的待处理计数');
    const pendingAttempt = crypto.randomUUID();
    await db.query(`INSERT INTO request_attempts(id,account_id,started_at) VALUES($1,$2,$3)`, [pendingAttempt, account, t(101)]);
    let backfillFinalizations = 0;
    await cycle.processObservation(db, { id: crypto.randomUUID(), account_id: account, provider_id: 'p', observed_at: t(105) },
      [{ kind: 'balance', unit: 'EUR', total: 100, remaining: '95.00' }], options);
    await cycle.reconcileCycles({ query(sql, params) {
      if (sql.includes('DELETE FROM quota_change_intervals WHERE cycle_id=$1')) {
        assert.match(sql, /UPDATE quota_cycles SET ended_at/);
        assert.doesNotMatch(sql, /COUNT\(DISTINCT/);
        backfillFinalizations++;
      }
      return db.query(sql, params);
    } }, options);
    assert.equal(backfillFinalizations, 1);
    const { rows: [withPending] } = await db.query(`SELECT quality->'pending_requests' AS pending,
      (SELECT COUNT(*)::int FROM quota_interval_requests WHERE cycle_id=$1 AND attempt_id=$2 AND relation='pending') AS links
      FROM quota_cycles WHERE id=$1`, [rebuilt.id, pendingAttempt]);
    assert.deepEqual(withPending, { pending: 1, links: 3 }, '跨多个区间的待处理请求只计一次');
    await db.query('UPDATE teams SET hide_provider_quota=TRUE');
    assert.equal((await cycle.queryQuotaCycles(db, range, 'user', 1)).total, 0);
    await assert.rejects(cycle.queryQuotaIntervals(db, id, range, 'user', 1), error => error.status === 404);
    await assert.rejects(cycle.exportQuotaCycle(db, id, range, 'user', 1), error => error.status === 404);
    await db.query('UPDATE teams SET hide_provider_quota=FALSE; DELETE FROM team_models');
    await assert.rejects(cycle.queryQuotaCycle(db, id, range, 'user', 1), error => error.status === 404);
  } finally {
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});
