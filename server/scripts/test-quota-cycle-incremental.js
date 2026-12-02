'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Pool } = require('pg');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const history = require('../utils/provider-quota-history');
const capture = require('../utils/request-quota-capture');
const cycle = require('../utils/quota-cycle-analysis');
const { DEFAULTS } = require('../utils/request-quota-config');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');

test('真实attempt schema：增量1000样本预算、无变化不scan、质量与两phase、完整导出、late usage', async context => {
  const cluster = createIsolatedPostgresFixture(context, 'quota-incremental');
  const admin = cluster.track(new Pool(cluster.connection));
  await cluster.assertIsolation(admin);
  const schema = `quota_incremental_${process.pid}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = cluster.track(new Pool({ ...cluster.connection, options: `-c search_path=${schema}` }));
  let samplesRead = 0, historyReads = 0, queryCount = 0;
  let seriesInserts = 0;
  let standaloneSeriesLocks = 0;
  let combinedSampleWrites = 0;
  let standaloneSeriesWrites = 0;
  let combinedLatestCycleReads = 0;
  let standaloneLatestCycleReads = 0;
  let standaloneLatestIntervalReads = 0;
  let cycleBoundaryWrites = 0;
  let combinedProgressWrites = 0;
  let standaloneProgressWrites = 0;
  const intervalWrites = [];
  const dirtyAttemptChecks = [];
  const reconciliationWorkReads = [];
  const factBatchReads = [];
  const requestPageReads = [];
  let standaloneLinkReads = 0;
  let standalonePendingClears = 0;
  let dirtyAttemptCleanups = 0;
  const finishedSeries = [];
  const factReads = new Map();
  const publicationFactReads = new Map();
  const liveReportFactReads = new Map();
  const reportReads = [];
  const reportWrites = [];
  const sampleReads = new Map();
  let tableProbes = 0;
  let joinedAttributionReads = 0;
  const attributionLiveAttempts = new Set();
  const preservedReads = new Map();
  const staleCycleReads = [];
  let backfillHistoryReads = 0;
  const db = { query: async (sql, params) => {
    queryCount++;
    const text = String(sql);
    if (text.startsWith('WITH publications AS (')) reportWrites.push(JSON.parse(params[0]));
    if (text.includes('AS has_dirty_attempts')) dirtyAttemptChecks.push(params[0]);
    assert.doesNotMatch(text, /FROM quota_change_intervals i WHERE cycle_id=ANY\(\$1::uuid\[\]\)/);
    if (text.includes('SUM(observed_consumption)') || text.includes('SELECT version,report FROM quota_cycle_reports')) reportReads.push(text);
    if (/to_regclass\('request_(?:attempts|quota_samples)'\)/.test(text)) tableProbes++;
    if (text.includes('FROM live WHERE live.id=request.attempt_id')) joinedAttributionReads++;
    assert.doesNotMatch(text, /^(SELECT id,version,confirmed_at FROM quota_cycles|WITH preserved_keys AS)/);
    if (text === 'SELECT * FROM quota_cycles WHERE id=ANY($1::uuid[])') staleCycleReads.push(params[0]);
    if (text.startsWith('INSERT INTO quota_cycle_series')) seriesInserts++;
    if (text.startsWith('SELECT 1 FROM quota_cycle_series') && text.endsWith('FOR UPDATE')) standaloneSeriesLocks++;
    if (text.includes('INSERT INTO quota_cycle_samples') && text.includes('UPDATE quota_cycle_series')) combinedSampleWrites++;
    if (text.startsWith('UPDATE quota_cycle_series') && text.includes('GREATEST(')) standaloneSeriesWrites++;
    if (text.includes('SELECT id,final_snapshot,version,quality FROM quota_cycles')) {
      if (text.includes('INSERT INTO quota_cycle_samples')) combinedLatestCycleReads++;
      else standaloneLatestCycleReads++;
    }
    if (/(?:UPDATE quota_cycles SET ended_at|INSERT INTO quota_change_intervals|INSERT INTO quota_cycles)/.test(text)) cycleBoundaryWrites++;
    if (text.includes('UPDATE quota_cycles SET final_snapshot=')) {
      if (text.includes('INSERT INTO quota_change_intervals')) combinedProgressWrites++;
      else standaloneProgressWrites++;
    }
    if (text.startsWith('SELECT * FROM quota_change_intervals WHERE cycle_id=$1 ORDER BY sequence DESC') ||
        text.startsWith('SELECT COALESCE(MAX(sequence),0)::int AS n FROM quota_change_intervals')) standaloneLatestIntervalReads++;
    if (/SELECT DISTINCT ON\(observed_at\)/.test(text)) {
      assert.match(text, /SELECT DISTINCT ON\(observed_at\) id,observed_at FROM quota_cycle_samples/);
      samplesRead++;
    }
    if (/SELECT.*(?:FROM quota_cycles|FROM request_attempts|FROM quota_cycle_samples)/s.test(text)) historyReads++;
    if (text.includes('INSERT INTO quota_interval_requests')) intervalWrites.push(params[0]);
    if (text.startsWith('WITH authorized AS (') && text.includes('SELECT DISTINCT ON(attempt_id)')) requestPageReads.push(text);
    if (text.startsWith('WITH picked AS (') && text.includes('SELECT DISTINCT ON(cycle_id,attempt_id)')) factBatchReads.push(params[0]);
    if (text.startsWith('SELECT attempt_id,interval_id,relation,version FROM quota_interval_requests')) standaloneLinkReads++;
    if (text.startsWith('UPDATE quota_change_intervals SET needs_link=FALSE')) standalonePendingClears++;
    if (text.includes('DELETE FROM quota_cycle_dirty_attempts')) {
      assert.match(text, /^WITH finished AS \(/);
      dirtyAttemptCleanups++;
    }
    if (text.startsWith('WITH finished AS (')) finishedSeries.push(JSON.parse(params[0]));
    if (text.includes('FROM request_quota_samples WHERE attempt_id=ANY')) {
      for (const id of params[0]) sampleReads.set(id, (sampleReads.get(id) ?? 0) + 1);
    }
    if (text.startsWith('WITH picked AS (') && text.includes('SELECT picked.attempt_id,detail.snapshot,detail.relation')) {
      factReads.set(params[0], (factReads.get(params[0]) ?? 0) + 1);
    }
    const result = await pool.query(sql, params);
    if (text.includes('jsonb_array_elements(detail.snapshot')) {
      const batched = Array.isArray(params[0]);
      const counts = batched ? publicationFactReads : liveReportFactReads;
      for (const cycleId of batched ? params[0] : [params[0]]) counts.set(cycleId, (counts.get(cycleId) ?? 0) + 1);
      for (const { attempt_id, snapshot, coverage_samples: samples, previous_report } of result.rows) {
        if (attempt_id == null) continue;
        if (batched) assert.equal(previous_report, null, '上一版报告不得在每条请求上重复传输');
        assert.equal(Object.hasOwn(snapshot, 'capture_status'), false);
        assert.equal(Object.hasOwn(snapshot, 'quota_samples'), false);
        for (const sample of samples ?? []) {
          assert.equal(Object.hasOwn(sample, 'observation_id'), false);
          assert.equal(Object.hasOwn(sample, 'normalized_snapshot'), false);
          assert.ok(sample.item_count == null || Number.isInteger(sample.item_count));
        }
      }
    }
    if (text.includes('contribution.facts')) {
      for (const row of result.rows) for (const { snapshot } of row.facts ?? []) {
        assert.equal(Object.hasOwn(snapshot, 'quota_samples'), false);
        assert.equal(Object.hasOwn(snapshot, 'capture_status'), false);
        assert.ok(Object.hasOwn(snapshot, 'termination_quality'));
      }
    }
    if (text.startsWith('WITH candidate_cycles AS (')) {
      reconciliationWorkReads.push(result.rows.map(row => [row.id, row.pending_intervals?.map(interval => interval.id) ?? []]));
    }
    if (text.startsWith('WITH locked_cycles AS (')) {
      backfillHistoryReads++;
      assert.match(text, /window_key=\$4 FOR UPDATE/);
      assert.match(text, /DISTINCT ON\(r\.attempt_id\) r\.attempt_id,r\.interval_id\s+FROM/);
      assert.match(text, /JOIN locked_cycles c ON c.id=r.cycle_id/);
      const locked = result.rows.filter(row => row.id !== null);
      assert.ok(locked.every(row => row.snapshot === null && Number.isInteger(row.version)));
      preservedReads.set(params[0], result.rows.filter(row => row.attempt_id !== null));
    }
    if (text.includes('FROM live WHERE live.id=request.attempt_id')) {
      assert.match(text, /DISTINCT ON\(attempt_id\) attempt_id AS saved_attempt_id,interval_id\s+FROM/);
      assert.match(text, /AND NOT EXISTS\(SELECT 1 FROM live WHERE live.id=request.attempt_id\)\s+ORDER BY attempt_id/);
      assert.equal(new Set(result.rows.map(row => row.id ?? row.saved_attempt_id)).size, result.rows.length);
      for (const row of result.rows) {
        assert.ok(!Object.hasOwn(row, 'credential_identity') && !Object.hasOwn(row, 'config_version') && !Object.hasOwn(row, 'owner_id'));
        if (!row.id) continue;
        attributionLiveAttempts.add(row.id);
        assert.equal(row.saved_attempt_id, null, '实时请求已有数据，不应保留同一请求的历史候选');
        assert.equal(row.saved_snapshot, null);
      }
    }
    return result;
  } };
  const account = crypto.randomUUID();
  const t = second => new Date(Date.UTC(2026, 0, 2, 0, 0, second)).toISOString();
  const range = { start: '2026-01-01', end: '2026-01-03' };
  const observe = (second, percent, resets_at = t(3600)) => cycle.processObservation(db, {
    id: crypto.randomUUID(), account_id: account, provider_id: 'p', observed_at: t(second), status: 'success'
  }, [{ kind: 'window', unit: 'percent', window_key: '5h', used_percent: percent, resets_at }]);
  try {
    assert.equal(DEFAULTS.reconciliation_seconds, 60);
    await db.query(`CREATE TABLE providers(id TEXT PRIMARY KEY,enabled BOOLEAN,quota_enabled BOOLEAN);
      CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE models(id TEXT PRIMARY KEY,provider TEXT);
      CREATE TABLE teams(id INTEGER PRIMARY KEY,hide_provider_quota BOOLEAN);
      CREATE TABLE user_teams(user_id INTEGER,team_id INTEGER);
      CREATE TABLE team_models(team_id INTEGER,model_id TEXT);
      INSERT INTO providers VALUES('p',TRUE,TRUE);
      INSERT INTO models VALUES('m','p'); INSERT INTO teams VALUES(1,FALSE);
      INSERT INTO user_teams VALUES(1,1); INSERT INTO team_models VALUES(1,'m');`);
    await history.ensureQuotaHistorySchema(db);
    await capture.ensureRequestQuotaSchema(db);
    await cycle.ensureQuotaCycleSchema(db);
    await db.query(`INSERT INTO provider_quota_accounts(id,identity,provider_id,label,scope) VALUES($1,'a','p','account','upstream_key')`, [account]);
    await db.query('INSERT INTO provider_quota_account_providers(account_id,provider_id) VALUES($1,\'p\')', [account]);
    assert.deepEqual(await capture.getCaptureConfig(pool), DEFAULTS);
    const started = performance.now();
    for (let i = 0; i < 1000; i++) await observe(i, i / 10);
    const elapsed = performance.now() - started;
    assert.equal(seriesInserts, 1, '1000次同序列观测只应尝试创建一次序列');
    assert.equal(combinedSampleWrites, 1001, '只有首次观测需要在初始化序列后重试');
    assert.equal(standaloneSeriesLocks, 0);
    assert.equal(standaloneSeriesWrites, 0);
    assert.equal(combinedLatestCycleReads, 1001);
    assert.equal(standaloneLatestCycleReads, 0);
    assert.equal(combinedProgressWrites, 999, '已有周期的观测应同时保存区间和周期进度');
    assert.equal(standaloneProgressWrites, 0);
    assert.equal(samplesRead, 0, '正常新样本不得读取整series');
    assert.ok(elapsed < Number(process.env.QUOTA_PERF_BUDGET_MS || 30000), `1000样本预算超限：${elapsed}ms`);
    assert.ok(queryCount < 16000, `1000样本SQL必须线性有界：${queryCount}`);
    await observe(1000, 100);
    const own = crypto.randomUUID(), other = crypto.randomUUID(), boundary = crypto.randomUUID();
    for (const [id, user, start, end, tokens] of [[own,1,1,2,10],[other,2,3,4,100],[boundary,1,2,3,5]]) {
      await db.query(`INSERT INTO request_attempts(id,logical_request_id,user_id,provider_id,account_id,started_at,ended_at,status,total_tokens,points,usage_quality,capture_status)
        VALUES($1,$1,$2,'p',$3,$4,$5,'success',$6,'0.000001','actual','success')`, [id,user,account,t(start),t(end),tokens]);
      for (const phase of ['baseline','terminal']) await db.query(`INSERT INTO request_quota_samples(id,attempt_id,phase,quality,normalized_snapshot)
        VALUES($1,$2,$3,'{"status":"success"}',$4::jsonb)`, [crypto.randomUUID(),id,phase,JSON.stringify({ observed_at:t(phase==='baseline'?start-1:end),items:[{kind:'window',unit:'percent',window_key:'5h',used_percent:phase==='baseline'?0:100}] })]);
    }
    await cycle.markSeriesDirty(db,account);
    await cycle.reconcileCycles(db,{now:t(1100)});
    const list = await cycle.queryQuotaCycles(db,range);
    const id = list.rows[0].id;
    const report = await cycle.queryQuotaCycle(db,id,range);
    assert.equal(report.cycle.state,'complete',JSON.stringify(report.cycle.quality));
    assert.equal(report.summary.points,'0.000003');
    const measureQueries = async read => {
      const before = queryCount;
      const result = await read();
      return { result, queries: queryCount - before };
    };
    liveReportFactReads.delete(id);
    factReads.delete(id);
    const currentReportRead = await measureQueries(() => cycle.queryQuotaCycle(db, id, range));
    assert.equal(currentReportRead.queries, 1, '授权及报告输入应共用一次查询');
    assert.equal(liveReportFactReads.get(id), 1);
    assert.equal(factReads.has(id), false, '实时报告不应读取完整请求快照');
    assert.deepEqual(currentReportRead.result, report);
    const personalReportRead = await measureQueries(() => cycle.queryQuotaCycle(db, id, range, 'user', 1));
    assert.equal(personalReportRead.queries, 1);
    assert.equal(personalReportRead.result.versions, undefined);
    assert.equal(personalReportRead.result.summary.total_tokens, 15);
    assert.ok(currentReportRead.result.cycle.started_at instanceof Date);
    assert.equal(typeof currentReportRead.result.cycle.end_percent, 'string');
    await assert.rejects(cycle.queryQuotaCycle(db, id, { ...range, version: report.cycle.version + 1 }, 'user', 1),
      error => error.status === 400);
    await assert.rejects(cycle.queryQuotaCycle(db, crypto.randomUUID(), { ...range, version: report.cycle.version + 1 }, 'user', 1),
      error => error.status === 404);
    const historicalReportRead = await measureQueries(() => cycle.queryQuotaCycle(db, id, { ...range, version: report.cycle.version }));
    assert.equal(historicalReportRead.queries, 1, '历史报告应一次完成授权与版本读取');
    assert.equal(historicalReportRead.result.summary.points, report.summary.points);
    const readRequests = limit => measureQueries(() => cycle.queryQuotaRequests(db,id,{...range,limit},'user',1));
    const { queries: singleRequestQueries } = await readRequests(1);
    const { result: requests, queries: twoRequestQueries } = await readRequests(2);
    assert.equal(twoRequestQueries, singleRequestQueries, '请求详情查询数不应随页内记录增加');
    assert.equal(twoRequestQueries, 2, '分页查询应同时探测采样表，只额外查询当前页的样本');
    const emptyRequests = await measureQueries(() => cycle.queryQuotaRequests(db,id,{...range,limit: 2,page: 2},'user',1));
    assert.equal(emptyRequests.queries, 1);
    assert.deepEqual(emptyRequests.result, { rows: [], total: 2, page: 2, limit: 2 });
    assert.equal(standaloneLinkReads, 0, '分页查询应同时读取区间关联');
    assert.equal(requests.total,2);
    assert.deepEqual(requests.rows.map(row => row.attempt_id), [boundary, own]);
    for (const row of requests.rows) {
      assert.deepEqual(row.samples.map(sample => sample.phase), ['baseline', 'terminal']);
      assert.equal(row.samples[0].normalized_snapshot.items.length,1);
      assert.ok(row.samples.every(sample => !Object.hasOwn(sample, 'attempt_id')));
      assert.ok(row.intervals.length && row.intervals.every(link => !Object.hasOwn(link, 'attempt_id')));
      const { rows: expectedLinks } = await db.query(`SELECT interval_id,relation,version FROM quota_interval_requests
        WHERE cycle_id=$1 AND attempt_id=$2 ORDER BY interval_id`, [id, row.attempt_id]);
      assert.deepEqual(row.intervals, expectedLinks);
    }
    const readIntervals = limit => measureQueries(() => cycle.queryQuotaIntervals(db,id,{...range,limit},'user',1));
    const { queries: oneIntervalQueries } = await readIntervals(1);
    const { result: intervals, queries: tenIntervalQueries } = await readIntervals(10);
    assert.equal(tenIntervalQueries, oneIntervalQueries, '用户区间汇总查询数不应随页内区间增加');
    assert.equal(tenIntervalQueries, 1, '授权、区间总数、分页及个人请求应共用一条查询');
    assert.equal(intervals.rows.length, 10);
    assert.equal(intervals.rows.reduce((total, row) => total + (row.summary.total_tokens ?? 0), 0), 15);
    const emptyIntervals = await cycle.queryQuotaIntervals(db,id,{...range,limit: 1,page: intervals.total + 1},'user',1);
    assert.deepEqual(emptyIntervals, { rows: [], total: intervals.total, page: intervals.total + 1, limit: 1 });
    const { result: adminIntervals, queries: adminIntervalQueries } = await measureQueries(() => cycle.queryQuotaIntervals(db,id,{...range,limit: 1}));
    assert.equal(adminIntervalQueries, 1);
    assert.equal(adminIntervals.total, intervals.total);
    assert.equal(adminIntervals.rows[0].id, intervals.rows[0].id);
    assert.equal(adminIntervals.rows[0].summary, undefined);
    assert.equal(adminIntervals.rows[0].facts, undefined);
    const membership = await db.query(`SELECT i.started_at,i.ended_at,r.relation FROM quota_interval_requests r JOIN quota_change_intervals i ON i.id=r.interval_id WHERE r.attempt_id=$1`,[boundary]);
    assert.equal(membership.rows.length,1,'精确start=end边界不应重复归集');
    const beforeScan=historyReads,beforeQueries=queryCount;
    for(let i=0;i<10;i++) assert.equal((await cycle.reconcileCycles(db,{now:t(1200)})).reconciled,0);
    assert.equal(historyReads,beforeScan,'空dirty/due队列不得扫描历史表');
    assert.equal(queryCount-beforeQueries,10);
    await db.query('UPDATE request_attempts SET total_tokens=20 WHERE id=$1',[own]);
    await cycle.markAccountDirty(db,account);
    await cycle.reconcileCycles(db,{now:t(1200)});
    assert.equal((await cycle.queryQuotaCycle(db,id,range,'user',1)).summary.total_tokens,25);
    await db.query(`UPDATE request_quota_samples SET quality='{"status":"unsupported"}' WHERE attempt_id=$1 AND phase='terminal'`,[own]);
    await cycle.markSeriesDirty(db,account);
    publicationFactReads.delete(id);
    reportReads.length = 0;
    await cycle.reconcileCycles(db,{now:t(1200)});
    assert.equal(publicationFactReads.get(id), 1, '完成对账和发布应共用一次报告字段读取');
    assert.equal(reportReads.length, 1, '报告发布只读取一次区间汇总和上一版本');
    assert.ok(reportReads[0].includes('SUM(observed_consumption)') && reportReads[0].includes('SELECT version,report FROM quota_cycle_reports'));
    const liveReport = await cycle.queryQuotaCycle(db,id,range);
    assert.equal(liveReport.cycle.state,'partial');
    const savedReport = await cycle.queryQuotaCycle(db,id,{...range, version: liveReport.cycle.version});
    assert.deepEqual(savedReport.coverage, liveReport.coverage);
    assert.deepEqual(savedReport.summary, liveReport.summary);
    assert.deepEqual(savedReport.dimensions, liveReport.dimensions);
    factReads.delete(id);
    const { result: full, queries: exportQueries } = await measureQueries(() => cycle.exportQuotaCycle(db,id,range,'user',1));
    assert.equal(exportQueries, 2, '版本校验后，JSON 导出的区间汇总和明细应合并读取');
    assert.equal(factReads.get(id), 1, '导出汇总、采样覆盖率和明细应共用请求快照');
    assert.equal(full.export.complete,true);
    assert.equal(full.requests.rows.length,2);
    assert.deepEqual(full.quota, liveReport.quota);
    assert.ok(full.requests.rows.every(row => !Object.hasOwn(row, 'observed_consumption') && Array.isArray(row.samples)));
    assert.ok(!JSON.stringify(full).includes(other));
    const filtered = await cycle.exportQuotaCycle(db,id,{...range,model_id:'unmatched'},'user',1);
    assert.equal(filtered.summary.attempts, 0);
    assert.equal(filtered.requests.total, 0);
    assert.deepEqual(filtered.coverage, full.coverage);
    await db.query(`INSERT INTO request_attempts(id,logical_request_id,user_id,provider_id,account_id,started_at,ended_at,status,capture_status)
      SELECT gen_random_uuid(),gen_random_uuid(),1,'p',$1,$2,$3,'failed','unsupported' FROM generate_series(1,205)`,[account,t(1),t(2)]);
    await cycle.markSeriesDirty(db,account);
    intervalWrites.length = 0;
    dirtyAttemptChecks.length = 0;
    await cycle.reconcileCycles(db,{now:t(1200)});
    const crowded = (await db.query(`SELECT interval_id,COUNT(*)::int AS attempts FROM quota_interval_requests
      WHERE cycle_id=$1 GROUP BY interval_id ORDER BY attempts DESC LIMIT 1`, [id])).rows[0];
    assert.equal(crowded.attempts, 206);
    assert.deepEqual(dirtyAttemptChecks, [account]);
    assert.deepEqual(intervalWrites, [crowded.interval_id], '已知脏请求只重算受影响的区间');
    await db.query(`INSERT INTO quota_interval_requests(interval_id,attempt_id,cycle_id,relation,snapshot,version)
      SELECT interval_id,$2,cycle_id,relation,snapshot || jsonb_build_object('started_at',$3::text),version
      FROM quota_interval_requests WHERE interval_id=$1 LIMIT 1`, [crowded.interval_id, crypto.randomUUID(), t(1000)]);
    await db.query('UPDATE quota_change_intervals SET needs_link=TRUE WHERE id=$1', [crowded.interval_id]);
    await cycle.markSeriesDirty(db,account);
    intervalWrites.length = 0;
    await cycle.reconcileCycles(db,{now:t(1200)});
    assert.equal(new Set(intervalWrites).size, intervals.total, '没有具体脏请求的账户级标记仍应重算所有区间');
    assert.equal((await db.query('SELECT COUNT(*)::int AS attempts FROM quota_interval_requests WHERE interval_id=$1', [crowded.interval_id])).rows[0].attempts, 206);
    const exported = await cycle.exportQuotaCycle(db,id,range,'user',1);
    assert.equal(exported.requests.rows.length,207,'完整导出不能截断200条');
    const { result: largePage, queries: largePageQueries } = await readRequests(200);
    assert.equal(largePage.rows.length, 200);
    assert.equal(largePageQueries, singleRequestQueries);
    requestPageReads.length = 0;
    const nextPage = await cycle.queryQuotaRequests(db, id, { ...range, limit: 200, page: 2 }, 'user', 1);
    assert.equal(nextPage.total, 207);
    assert.equal(nextPage.rows.length, 7);
    assert.equal(new Set([...largePage.rows, ...nextPage.rows].map(row => row.attempt_id)).size, 207);
    assert.equal(requestPageReads.length, 1, '总数与分页只去重一次');
    const beyond = await cycle.queryQuotaRequests(db, id, { ...range, limit: 200, page: 3 }, 'user', 1);
    assert.deepEqual(beyond, { rows: [], total: 207, page: 3, limit: 200 });
    const unmatched = await cycle.queryQuotaRequests(db, id, { ...range, model_id: 'missing' }, 'user', 1);
    assert.equal(unmatched.total, 0);
    assert.deepEqual(unmatched.rows, []);
    const beforeBoundary = cycleBoundaryWrites;
    const { cycles: [openedId] } = await observe(1001,0,t(7200));
    assert.equal(cycleBoundaryWrites - beforeBoundary, 1, '换窗的三项写入应合并为一次');
    const { rows: [transition] } = await db.query(`SELECT boundary.id,previous.ended_at,opened.started_at,opened.state,
      boundary.event,boundary.sequence,boundary.before_snapshot,boundary.after_snapshot FROM quota_cycles previous
      JOIN quota_cycles opened ON opened.id=$2 JOIN quota_change_intervals boundary ON boundary.cycle_id=previous.id
      WHERE previous.id=$1 ORDER BY boundary.sequence DESC LIMIT 1`, [id, openedId]);
    assert.equal(transition.ended_at.toISOString(), t(1001));
    assert.equal(transition.started_at.toISOString(), t(1001));
    assert.equal(transition.state, 'active');
    assert.equal(transition.event, 'reset');
    assert.equal(transition.sequence, 1001);
    assert.equal(transition.before_snapshot.used_percent, 100);
    assert.equal(transition.after_snapshot.used_percent, 0);
    reconciliationWorkReads.length = 0;
    factBatchReads.length = 0;
    reportReads.length = 0;
    reportWrites.length = 0;
    await cycle.reconcileCycles(db,{now:t(1200)});
    assert.equal(reconciliationWorkReads.length, 1, '同一序列的周期和待处理区间应一次读取');
    assert.deepEqual(new Map(reconciliationWorkReads[0]), new Map([[id, [transition.id]], [openedId, []]]));
    assert.equal(factBatchReads.length, 1, '同一批报告应合并读取各周期的请求快照');
    assert.deepEqual(new Set(factBatchReads[0]), new Set([id, openedId]));
    assert.equal(reportReads.length, 1, '同一批报告应共用区间汇总和上一版本查询');
    assert.match(reportReads[0], /SELECT DISTINCT ON\(cycle_id,attempt_id\)/, '发布输入与请求事实应在同一条查询读取');
    assert.equal(reportWrites.length, 1, '同一批报告应共用一次发布写入');
    assert.deepEqual(new Set(reportWrites[0].map(item => item.id)), new Set([id, openedId]));
    const closedReport = await cycle.queryQuotaCycle(db,id,range);
    const closed = closedReport.cycle;
    const openedReport = await cycle.queryQuotaCycle(db, openedId, range);
    const { rows: publishedReports } = await db.query(`SELECT cycle_id,report FROM quota_cycle_reports
      WHERE (cycle_id,version) IN (($1,$2),($3,$4))`, [id, closed.version, openedId, openedReport.cycle.version]);
    assert.deepEqual(new Map(publishedReports.map(row => [row.cycle_id, row.report.summary.attempts])),
      new Map([[id, 208], [openedId, 0]]));
    assert.deepEqual(publishedReports.find(row => row.cycle_id === openedId).report.quota,
      { observed_consumption: null, percent_change: null, intervals: 0 });
    assert.equal(Number(closed.end_percent),100);
    assert.equal(closed.final_snapshot.used_percent,100);
    assert.equal(standaloneLatestIntervalReads, 0, '增量写入和换窗都不应单独读取最后区间');
    await cycle.processObservation(db,{id:crypto.randomUUID(),account_id:account,provider_id:'p',observed_at:t(2000)},[{kind:'window',unit:'percent',window_key:'stale',used_percent:0,resets_at:t(2030)}]);
    for(const [second,value] of [[2035,0],[2040,10],[2045,20]]) await cycle.processObservation(db,{id:crypto.randomUUID(),account_id:account,provider_id:'p',observed_at:t(second)},[{kind:'window',unit:'percent',window_key:'stale',used_percent:value,resets_at:t(2030)}]);
    await cycle.reconcileCycles(db,{now:t(2100)});
    const stale=(await cycle.queryQuotaCycles(db,range)).rows.filter(row=>row.window_key==='stale');
    assert.equal(stale.length,1);
    assert.equal((await cycle.queryQuotaIntervals(db,stale[0].id,range)).rows.filter(row=>row.event==='consumption').length,2);
    assert.notEqual(cycle.classify({used_percent:10,resets_at:t(3600)},{kind:'window',used_percent:11,resets_at:null}), 'reset');
    await db.query('DELETE FROM request_quota_samples WHERE attempt_id=$1', [boundary]);
    const { result: retained } = await readRequests(1);
    assert.equal(retained.rows[0].attempt_id, boundary);
    assert.deepEqual(retained.rows[0].samples, retained.rows[0].snapshot.quota_samples);
    assert.equal(retained.rows[0].samples.length, 2);
    const backfillAccount = crypto.randomUUID();
    const spanningAttempt = crypto.randomUUID();
    await db.query(`INSERT INTO provider_quota_accounts(id,identity,provider_id,label,scope) VALUES($1,'backfill','p','Backfill','upstream_key')`, [backfillAccount]);
    await db.query(`INSERT INTO request_attempts(id,logical_request_id,provider_id,account_id,started_at,ended_at,status,capture_status)
      VALUES($1,$1,'p',$2,$3,$4,'success','success')`, [spanningAttempt, backfillAccount, t(2301), t(2319)]);
    await db.query(`INSERT INTO request_quota_samples(id,attempt_id,phase,quality) VALUES($1,$2,'baseline','{"status":"success"}')`,
      [crypto.randomUUID(), spanningAttempt]);
    const backfillObserve = (second, used_percent) => cycle.processObservation(db,
      { id: crypto.randomUUID(), account_id: backfillAccount, provider_id: 'p', observed_at: t(second) },
      [{ kind: 'window', unit: 'percent', window_key: 'backfill', used_percent }]);
    for (const [second, usedPercent] of [[2300, 0], [2310, 10], [2320, 20], [2315, 15]]) await backfillObserve(second, usedPercent);
    const linkedSampleStatuses = async () => (await db.query(`SELECT snapshot->'quota_samples'->0->'quality'->>'status' AS status
      FROM quota_interval_requests WHERE attempt_id=$1`, [spanningAttempt])).rows.map(row => row.status);
    const beforeProbes = tableProbes;
    const beforeBackfillWrites = intervalWrites.length;
    const beforeAttributionReads = joinedAttributionReads;
    const beforeHistoryReads = backfillHistoryReads;
    const beforeStaleCycleReads = staleCycleReads.length;
    await cycle.reconcileCycles(db, { now:t(2330) });
    assert.equal(backfillHistoryReads - beforeHistoryReads, 1, '旧周期锁定与保留请求读取应合并为一次查询');
    assert.equal(staleCycleReads.length, beforeStaleCycleReads, '保留周期标识的回补不应读取旧周期完整快照');
    assert.equal(joinedAttributionReads - beforeAttributionReads, 3, '回补的每个区间应一次读取实时与历史请求');
    assert.equal(tableProbes - beforeProbes, 1, '整轮回补与对账只需探测一次请求相关表');
    assert.equal(sampleReads.get(spanningAttempt), 1);
    assert.deepEqual(await linkedSampleStatuses(), ['success', 'success', 'success']);
    const { rows: backfilled } = await db.query(`SELECT i.id,i.needs_link FROM quota_change_intervals i
      JOIN quota_cycles c ON c.id=i.cycle_id WHERE c.account_id=$1`, [backfillAccount]);
    const backfillWrites = intervalWrites.slice(beforeBackfillWrites);
    assert.equal(backfilled.length, 3);
    for (const interval of backfilled) {
      assert.equal(interval.needs_link, false);
      assert.equal(backfillWrites.filter(id => id === interval.id).length, 1);
    }
    await db.query(`UPDATE request_quota_samples SET quality='{"status":"failed"}' WHERE attempt_id=$1`, [spanningAttempt]);
    attributionLiveAttempts.clear();
    await cycle.reconcileCycles(db, { now:t(2340) });
    assert.ok(attributionLiveAttempts.has(spanningAttempt), '重新对账应以实时行替换已归档的同一请求');
    assert.equal(tableProbes - beforeProbes, 2);
    assert.equal(sampleReads.get(spanningAttempt), 2);
    assert.deepEqual(await linkedSampleStatuses(), ['failed', 'failed', 'failed']);
    await db.query('DELETE FROM request_quota_samples WHERE attempt_id=$1', [spanningAttempt]);
    await db.query('DELETE FROM request_attempts WHERE id=$1', [spanningAttempt]);
    await db.query(`UPDATE quota_interval_requests AS request SET version=100,
      snapshot=jsonb_set(request.snapshot,'{quota_samples,0,quality,status}','"success"')
      FROM quota_change_intervals AS interval WHERE request.interval_id=interval.id AND request.attempt_id=$1 AND interval.sequence=2`, [spanningAttempt]);
    await backfillObserve(2312, 12);
    await cycle.reconcileCycles(db, { now: t(2350) });
    const preserved = preservedReads.get(backfillAccount);
    assert.deepEqual(preserved.map(row => row.attempt_id), [spanningAttempt]);
    assert.equal(preserved[0].snapshot.quota_samples[0].quality.status, 'success');
    assert.equal((await linkedSampleStatuses()).length, 4, '实时请求清理后仍能把快照关联到新增区间');
    await backfillObserve(2325, 0);
    await cycle.reconcileCycles(db, { now: t(2360) });
    const { rows: previousCycles } = await db.query('SELECT id FROM quota_cycles WHERE account_id=$1', [backfillAccount]);
    assert.equal(previousCycles.length, 2);
    await backfillObserve(2300, 0);
    await backfillObserve(2325, 0);
    reportWrites.length = 0;
    staleCycleReads.length = 0;
    await cycle.reconcileCycles(db, { now: t(2370) });
    const invalidationWrites = reportWrites.filter(batch => batch.some(item => item.reason === 'reconciliation_invalidated'));
    assert.equal(invalidationWrites.length, 1);
    const previousIds = previousCycles.map(row => row.id);
    assert.equal(staleCycleReads.length, 1);
    assert.deepEqual(new Set(staleCycleReads[0]), new Set(previousIds));
    assert.deepEqual(new Set(invalidationWrites[0].map(item => item.id)), new Set(previousIds));
    const { rows: invalidations } = await db.query(`SELECT cycles.state, reports.reason, reports.report
      FROM quota_cycles cycles JOIN quota_cycle_reports reports ON reports.cycle_id=cycles.id AND reports.version=cycles.version
      WHERE cycles.id=ANY($1::uuid[])`, [previousIds]);
    assert.equal(invalidations.length, 2);
    assert.ok(invalidations.every(row => row.state === 'invalidated' && row.reason === 'reconciliation_invalidated' && row.report.cycle.state === row.state));
    const cleanupAccounts = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const futureAccount = crypto.randomUUID();
    await db.query(`INSERT INTO quota_cycle_dirty_attempts(attempt_id,account_id,started_at)
      SELECT gen_random_uuid(),account_id,$2 FROM unnest($1::uuid[]) AS accounts(account_id)`, [cleanupAccounts, t(1)]);
    await db.query(`INSERT INTO quota_cycle_series(account_id,kind,unit,window_key,dirty,due_at)
      VALUES ($1,'window','percent','cleanup',TRUE,$4),($2,'window','percent','cleanup',FALSE,$4),
             ($3,'window','percent','cleanup',FALSE,$5)`, [...cleanupAccounts.slice(0, 2), futureAccount, t(2200), t(2201)]);
    dirtyAttemptCleanups = 0;
    finishedSeries.length = 0;
    assert.deepEqual(await cycle.reconcileCycles(db,{now:t(2200)}), { reconciled: 2 });
    assert.equal(finishedSeries.length, 1);
    assert.deepEqual(new Set(finishedSeries[0].map(row => row.account_id)), new Set(cleanupAccounts.slice(0, 2)));
    const { rows: finalized } = await db.query(`SELECT dirty,request_dirty,rebuild_required,due_at,last_reconcile_at
      FROM quota_cycle_series WHERE account_id=ANY($1::uuid[])`, [cleanupAccounts]);
    assert.deepEqual(finalized, Array(2).fill({ dirty: false, request_dirty: false, rebuild_required: false,
      due_at: null, last_reconcile_at: new Date(t(2200)) }));
    const { rows: [future] } = await db.query('SELECT due_at,last_reconcile_at FROM quota_cycle_series WHERE account_id=$1', [futureAccount]);
    assert.deepEqual(future, { due_at: new Date(t(2201)), last_reconcile_at: null });
    assert.equal(dirtyAttemptCleanups, 1, '多个账户的脏请求应一次清理');
    assert.deepEqual((await db.query('SELECT account_id FROM quota_cycle_dirty_attempts WHERE account_id=ANY($1::uuid[])', [cleanupAccounts])).rows,
      [{ account_id: cleanupAccounts[2] }]);
    const removedAccount = cleanupAccounts[2];
    await pool.query(`INSERT INTO quota_cycle_series(account_id,kind,unit,window_key,dirty)
      VALUES($1,'window','percent','removed',TRUE)`, [removedAccount]);
    await pool.query('UPDATE quota_cycle_series SET due_at=$2 WHERE account_id=$1', [futureAccount, t(2200)]);
    const raced = { async query(sql, params) {
      const result = await pool.query(sql, params);
      if (sql.includes('WHERE NOT dirty AND due_at <= $1')) {
        assert.deepEqual(Object.keys(result.rows.find(row => row.account_id === removedAccount)),
          ['account_id', 'kind', 'unit', 'window_key']);
        assert.ok(result.rows.some(row => row.account_id === futureAccount));
        await pool.query('DELETE FROM quota_cycle_series WHERE account_id=$1', [removedAccount]);
        await pool.query('UPDATE quota_cycle_series SET due_at=$2 WHERE account_id=$1', [futureAccount, t(2201)]);
      } else if (sql.startsWith('WITH finished AS (')) {
        assert.deepEqual(JSON.parse(params[0]), [], '已移除或改期的序列不得重新读取到期周期');
      } else {
        assert.doesNotMatch(sql, /FROM quota_cycles/, '已移除或改期的序列不得进入对账');
        if (sql.includes('AS has_dirty_attempts')) assert.deepEqual(result.rows, []);
      }
      return result;
    } };
    assert.deepEqual(await cycle.reconcileCycles(raced, { now: t(2200) }), { reconciled: 0 });
    assert.deepEqual((await pool.query('SELECT due_at,last_reconcile_at FROM quota_cycle_series WHERE account_id=$1', [futureAccount])).rows, [future]);
    assert.equal(standalonePendingClears, 0, '区间关联写入应一并清除待处理标记');
    assert.equal((await db.query('SELECT COUNT(*)::int AS pending FROM quota_change_intervals WHERE needs_link')).rows[0].pending, 0);
    const concurrentAccount = crypto.randomUUID();
    await db.query(`INSERT INTO provider_quota_accounts(id,identity,provider_id,label,scope)
      VALUES($1,'concurrent','p','Concurrent','upstream_key')`, [concurrentAccount]);
    const observation = { id: crypto.randomUUID(), account_id: concurrentAccount, provider_id: 'p', observed_at: t(2400) };
    const items = ['concurrent-a', 'concurrent-b'].map(window_key => ({ kind: 'window', unit: 'percent', window_key, used_percent: 0 }));
    const lockQueries = [];
    const measuredPool = {
      get totalCount() { return pool.totalCount; },
      async connect() {
        const client = await pool.connect();
        return { release: () => client.release(), query(sql, params) {
          if (sql.includes('pg_advisory_xact_lock')) lockQueries.push(params);
          return client.query(sql, params);
        } };
      },
    };
    const concurrent = await Promise.all([
      cycle.processObservation(measuredPool, observation, items),
      cycle.processObservation(measuredPool, observation, [...items].reverse()),
    ]);
    assert.deepEqual(concurrent.map(result => result.cycles.length).sort(), [0, 2]);
    assert.equal(lockQueries.length, 2, '每个观测只应执行一条批量锁查询');
    assert.ok(lockQueries.every(([keys]) => keys.length === 2));
    const { rows: concurrentSeries } = await pool.query(`SELECT dirty,rebuild_required,
      (SELECT COUNT(*)::int FROM quota_cycle_samples WHERE account_id=$1) AS samples
      FROM quota_cycle_series WHERE account_id=$1`, [concurrentAccount]);
    assert.deepEqual(concurrentSeries, Array(2).fill({ dirty: true, rebuild_required: false, samples: 2 }));
    await cycle.processObservation(db, { ...observation, id: crypto.randomUUID(), observed_at: t(2410) },
      items.map(item => ({ ...item, used_percent: 10 })));
    const sharedAttempt = crypto.randomUUID();
    const sharedSample = crypto.randomUUID();
    await db.query(`INSERT INTO request_attempts(id,logical_request_id,provider_id,account_id,started_at,ended_at,status,capture_status)
      VALUES($1,$1,'p',$2,$3,$4,'success','success')`, [sharedAttempt, concurrentAccount, t(2401), t(2405)]);
    await db.query(`INSERT INTO request_quota_samples(id,attempt_id,phase,quality) VALUES($1,$2,'baseline','{"status":"success"}')`,
      [sharedSample, sharedAttempt]);
    const linkedStatuses = async () => (await db.query(`SELECT c.window_key,r.snapshot->'quota_samples'->0->'quality'->>'status' AS status
      FROM quota_interval_requests r JOIN quota_cycles c ON c.id=r.cycle_id WHERE r.attempt_id=$1 ORDER BY c.window_key`, [sharedAttempt])).rows;
    const expectedStatuses = status => items.map(({ window_key }) => ({ window_key, status }));
    await cycle.reconcileCycles(db, { now: t(2420) });
    assert.equal(sampleReads.get(sharedAttempt), 1, '同一账户的两个窗口只读取一次请求样本');
    assert.deepEqual(await linkedStatuses(), expectedStatuses('success'));
    await db.query(`UPDATE request_quota_samples SET quality='{"status":"failed"}' WHERE id=$1`, [sharedSample]);
    await cycle.reconcileCycles(db, { now: t(2430) });
    assert.equal(sampleReads.get(sharedAttempt), 2, '下一轮应重新读取已更新的请求样本');
    assert.deepEqual(await linkedStatuses(), expectedStatuses('failed'));
    console.log(`quota incremental perf: 1000 samples ${elapsed.toFixed(0)}ms, ${queryCount} SQL total, ${samplesRead} full-series reads`);
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  }
});
