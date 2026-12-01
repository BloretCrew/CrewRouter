'use strict';

// Dependency mocks keep this test independent of databases and upstreams.
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const state = {};
const calls = [];
const pool = { query };
const mocks = new Map([
  [path.resolve(__dirname, '../models/database.js'), { pool }],
  [path.resolve(__dirname, '../utils/quota-data.js'), { getUserQuotaBuffer: () => { assert.fail('quota must not read reporting buffers'); } }],
]);
const originalLoad = Module._load;
let checkQuotaRules;
let calculatePointsToDeduct;
let canConsumePoints;
try {
  Module._load = function load(request, parent, isMain) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    return mocks.has(resolved) ? mocks.get(resolved) : originalLoad.call(this, request, parent, isMain);
  };
  ({ checkQuotaRules, calculatePointsToDeduct, canConsumePoints } = require('../utils/points-deduct'));
} finally {
  Module._load = originalLoad;
}

function reset(overrides = {}) {
  Object.assign(state, {
    rules: [{ rule_type: 'requests', rule_value: 3, duration_hours: 24 }],
    records: [], probes: [], error: null, teamError: null, aborted: false,
    onSnapshot: null,
  }, overrides);
  calls.length = 0;
}

async function query(sql, values = []) {
  calls.push({ sql, values });
  if (sql.startsWith('ROLLBACK TO SAVEPOINT')) { state.aborted = false; return { rows: [] }; }
  if (state.aborted) throw Object.assign(new Error('transaction aborted'), { code: '25P02' });
  if (/^(SAVEPOINT|RELEASE SAVEPOINT)/.test(sql)) return { rows: [] };
  if (sql.includes('SELECT quota_rules')) {
    if (state.teamError) throw state.teamError;
    return { rows: [{ quota_rules: state.rules }] };
  }
  assert.match(sql, /FROM usage_records WHERE user_id = \$1 AND created_at >= statement_timestamp\(\) - \(\$2/);
  const [userId, longest, ...windows] = values;
  assert.equal(longest, Math.max(...windows));
  const records = state.records.filter(item => item.user_id === userId);
  let probes = [];
  if (sql.includes('FROM model_trace_probes')) {
    assert.match(sql, /UNION ALL/);
    assert.match(sql, /JOIN model_trace_jobs j ON j.id = p.job_id/);
    assert.match(sql, /p.status = 'reserved' AND p.quota_covered = TRUE/);
    assert.ok(!/j.status/.test(sql), 'terminal jobs can still have recoverable reservations');
    if (state.error) {
      if (calls.some(call => call.sql.startsWith('SAVEPOINT'))) state.aborted = true;
      throw state.error;
    }
    probes = state.probes.filter(item => item.user_id === userId && item.status === 'reserved' && item.quota_covered);
    state.onSnapshot?.();
  }
  const row = {};
  const aggregates = [...sql.matchAll(/(COUNT\(\*\)|SUM\(weight\)) FILTER \(WHERE created_at >= statement_timestamp\(\) - \(\$(\d+)::double precision \* INTERVAL '1 hour'\)\), 0\) AS (total_\d+)/g)];
  assert.equal(aggregates.length, windows.length);
  for (const [, aggregate, param, column] of aggregates) {
    const since = Date.now() - values[Number(param) - 1] * 3600000;
    const tokens = aggregate === 'SUM(weight)';
    const used = records.filter(item => item.created_at >= since).reduce((sum, item) => sum + (tokens ? item.weighted_tokens : 1), 0);
    const held = probes.filter(item => item.created_at >= since).reduce((sum, item) => sum + (tokens ? item.reserved_weight : 1), 0);
    row[column] = String(used + held);
  }
  return { rows: [row] };
}

const now = new Date();
const record = (weight = 10) => ({ user_id: 1, created_at: now, weighted_tokens: weight });
const probe = (overrides = {}) => ({ user_id: 1, created_at: now, status: 'reserved', quota_covered: true, reserved_weight: 20, ...overrides });
const points = () => calculatePointsToDeduct({ userId: 1, teamId: 2, weightedTokens: 2000000, pointsCost: 99 });

async function main() {
  reset();
  assert.equal(await checkQuotaRules(1, null), null);
  assert.equal(calls.length, 0);

  reset({ records: [record(), record(7)], probes: [probe(), probe({ quota_covered: false }), probe({ status: 'completed' }),
    probe({ user_id: 2 }), probe({ created_at: new Date(0) })] });
  let rules = await checkQuotaRules(1, 2);
  assert.equal(rules[0].used, 3);
  assert.equal(rules[0].remaining, 0);
  assert.equal(rules[0].exceeded, true);
  assert.equal(await points(), 2);
  assert.equal(calls.filter(call => call.sql.includes('FROM model_trace_probes')).length, 2);

  reset({ rules: [{ rule_type: 'tokens', rule_value: 38, duration_hours: 24 }], records: [record(), record(7)],
    probes: [probe(), probe({ quota_covered: false })] });
  rules = await checkQuotaRules(1, 2);
  assert.equal(rules[0].used, 37);
  assert.equal(rules[0].remaining, 1);
  assert.equal(await points(), 0, 'one remaining token covers a request larger than the remainder');
  state.rules[0].rule_value = 37;
  assert.equal(await points(), 2, 'exact boundary is exhausted');
  state.rules[0].rule_value = 36;
  assert.equal(await points(), 2);
  state.rules.push({ rule_type: 'requests', rule_value: 4, duration_hours: 24 });
  assert.equal(await points(), 0, 'any rule with remaining quota makes the request free');

  reset({ rules: [
    { rule_type: 'requests', rule_value: 1, duration_hours: 1 },
    { rule_type: 'tokens', rule_value: 100, duration_hours: 24 },
    { rule_type: 'tokens', rule_value: 20, duration_hours: 24 },
  ], records: [record(10), { ...record(20), created_at: new Date(Date.now() - 2 * 3600000) }] });
  rules = await checkQuotaRules(1, 2, { query });
  assert.deepEqual(rules.map(rule => rule.used), [1, 30, 30]);
  assert.deepEqual(rules.map(rule => rule.exceeded), [true, false, true]);
  const aggregates = calls.filter(call => call.sql.includes('FROM usage_records'));
  assert.equal(aggregates.length, 1);
  assert.equal(aggregates[0].values.length, 4, 'duplicate rules reuse the same aggregate');
  assert.equal(calls.filter(call => call.sql.startsWith('SAVEPOINT')).length, 1);
  assert.equal(await points(), 0, 'available longer token window overrides exhausted short request window');
  assert.equal(await canConsumePoints({ userId: 1, teamId: 2, balance: 0 }), true);

  for (const client of [null, { query }]) {
    reset({ records: [record()], error: Object.assign(new Error('missing table'), { code: '42P01' }) });
    rules = await checkQuotaRules(1, 2, client);
    assert.equal(rules[0].used, 1);
    assert.equal(state.aborted, false);
    assert.equal(calls.filter(call => call.sql.includes('FROM usage_records')).length, 2);
    if (client) {
      assert.deepEqual(calls.filter(call => /SAVEPOINT/.test(call.sql)).map(call => call.sql),
        ['SAVEPOINT model_trace_quota', 'ROLLBACK TO SAVEPOINT model_trace_quota', 'RELEASE SAVEPOINT model_trace_quota']);
    }
    for (const code of ['42501', '08006', '57014']) {
      const error = Object.assign(new Error('quota statistics unavailable'), { code });
      reset({ error });
      await assert.rejects(checkQuotaRules(1, 2, client), actual => actual === error);
      assert.equal(calls.filter(call => call.sql.includes('FROM usage_records')).length, 1, 'non-migration errors must not fall back');
      assert.equal(state.aborted, false);
    }
  }

  reset({ teamError: new Error('existing team lookup failure') });
  assert.equal(await checkQuotaRules(1, 2), null, 'retain existing team lookup fallback');
  reset({ rules: [] });
  assert.equal(await points(), 99);

  for (const rules of [null, [], [{ exceeded: true }], [{ exceeded: true }, { exceeded: false }]]) {
    for (const balance of [-1, 0, '0.000001']) {
      const deps = { checkQuotaRules: async () => rules };
      const args = { userId: 1, teamId: 2, balance, weightedTokens: 2000000, pointsCost: 99 };
      const points = await calculatePointsToDeduct(args, deps);
      assert.equal(points, rules?.length ? (rules.some(rule => !rule.exceeded) ? 0 : 2) : 99);
      assert.equal(await canConsumePoints(args, deps), points === 0 || Number(balance) > 0);
    }
  }

  for (const ruleType of ['requests', 'tokens']) {
    for (const settled of [false, true]) {
      reset({ rules: [{ rule_type: ruleType, rule_value: 100, duration_hours: 24 }],
        records: settled ? [record(20)] : [], probes: settled ? [probe({ status: 'completed' })] : [probe()],
        onSnapshot: () => { state.records = [record(20)]; state.probes = [probe({ status: 'completed' })]; } });
      rules = await checkQuotaRules(1, 2, { query });
      assert.equal(rules[0].used, ruleType === 'requests' ? 1 : 20, 'settlement is counted exactly once in the statement snapshot');
      assert.equal(calls.filter(call => call.sql.includes('FROM usage_records')).length, 1);
    }
  }
  reset();
  const client = { query };
  assert.equal(await calculatePointsToDeduct({ userId: 1, teamId: 2, weightedTokens: 2000000, pointsCost: 99 }, { client }), 0);
  assert.equal(calls.filter(call => call.sql.startsWith('SAVEPOINT')).length, 1, 'billing forwards its transaction client');
  console.log('PASS ModelTrace shared quota: free/paid reservations, requests/tokens, boundaries, migration fallback, errors, settlement snapshots');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
