'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const { METRIC_COLUMNS, usageMetricPlaceholders, usageMetricValues } = require('../utils/request-metrics');

const root = path.join(__dirname, '..');
const { dir: gatewayDir, entry: apiEntry, source: apiSource } = require('./test-support/gateway-source');
const playgroundSource = fs.readFileSync(path.join(root, 'routes/playground.js'), 'utf8');
const initDbSource = fs.readFileSync(path.join(root, 'scripts/init-db.js'), 'utf8');

function* visit(node, parent, owner) {
  if (!node?.type) return;
  yield { node, parent, owner };
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      yield* visit(child, node, parent);
    }
  }
}

function isCall(node, name) {
  return node?.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === name;
}

function verifyUsageInserts(source, filename) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', locations: true });
  let inserts = 0;
  for (const { node, parent, owner } of visit(ast)) {
    const sqlStart = node.type === 'TemplateLiteral' ? node.quasis[0].value.cooked : node.value;
    if (typeof sqlStart !== 'string' || !/^\s*INSERT\s+INTO\s+usage_records\b/i.test(sqlStart)) continue;
    inserts++;
    const label = `${filename}:${node.loc.start.line}`;
    assert.equal(node.type, 'TemplateLiteral', `${label}: expected a usage SQL template`);
    assert.equal(parent?.key?.name, 'usageQuery', `${label}: expected a billing usageQuery`);
    const values = owner?.properties?.find(property => property.key?.name === 'usageValues')?.value;
    assert.equal(values?.type, 'ArrayExpression', `${label}: expected billing usageValues`);
    const [columns, placeholders] = node.expressions;
    assert.equal(node.expressions.length, 2, `${label}: expected metric columns and placeholders`);
    assert.equal(columns?.name, 'USAGE_METRIC_COLUMNS', `${label}: missing metric columns`);
    assert.match(node.quasis[1].value.cooked, /^\s*\)\s*VALUES\s*\(/i, `${label}: metric columns must be last`);
    assert.ok(isCall(placeholders, 'usageMetricPlaceholders'), `${label}: missing metric placeholders`);
    assert.match(node.quasis[2].value.cooked, /^\s*\)/, `${label}: metric placeholders must be last`);

    const metricValues = values.elements.at(-1);
    assert.ok(metricValues?.type === 'SpreadElement' && isCall(metricValues.argument, 'usageMetricValues'),
      `${label}: metric values must be spread last`);
    let precedingValues = 0;
    for (const element of values.elements.slice(0, -1)) {
      if (element?.type !== 'SpreadElement') precedingValues++;
      else {
        assert.ok(isCall(element.argument, 'modelIdentityValues'), `${label}: unexpected spread before metric values`);
        precedingValues += 3;
      }
    }
    const base = placeholders.arguments[0]?.value;
    assert.equal(base, precedingValues + 1, `${label}: metric placeholders must start at the first metric value`);
    const ordinaryParams = [...node.quasis[1].value.cooked.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
    assert.deepEqual([...new Set(ordinaryParams)].sort((first, second) => first - second),
      Array.from({ length: precedingValues }, (_, index) => index + 1), `${label}: ordinary SQL placeholders must match ordinary values`);
  }
  return inserts;
}

test('every gateway usage insert carries latency metrics in the matching parameter positions', () => {
  let inserts = verifyUsageInserts(apiEntry, 'api.js');
  for (const name of fs.readdirSync(gatewayDir).filter(name => name.endsWith('.js'))) {
    inserts += verifyUsageInserts(fs.readFileSync(path.join(gatewayDir, name), 'utf8'), `gateway/${name}`);
  }
  assert.ok(inserts > 0, 'no gateway usage inserts were inspected');
});

test('playground usage inserts carry latency metrics in the matching parameter positions', () => {
  assert.ok(verifyUsageInserts(playgroundSource, 'playground.js') > 0);
});

test('one correctly wired insert cannot mask another insert with missing or shifted metrics', () => {
  const insert = 'recordUsageAndDeduct({ usageQuery: `INSERT INTO usage_records (user_id, ${USAGE_METRIC_COLUMNS}) '
    + 'VALUES ($1, ${usageMetricPlaceholders(2)}) RETURNING id`, usageValues: [userId, ...usageMetricValues(metrics)] });';
  assert.equal(verifyUsageInserts(insert, 'fixture.js'), 1);
  for (const [broken, error] of [
    [insert.replace('...usageMetricValues(metrics)', 'metrics'), /fixture\.js:2: metric values must be spread last/],
    [insert.replace('usageMetricPlaceholders(2)', 'usageMetricPlaceholders(3)'), /fixture\.js:2: metric placeholders must start/],
  ]) {
    assert.throws(() => verifyUsageInserts(`${insert}\n${broken}`, 'fixture.js'), error);
  }
});

test('metric column, placeholder and value lists have the same length', () => {
  assert.equal(usageMetricPlaceholders(1).split(', ').length, METRIC_COLUMNS.length);
  assert.equal(usageMetricValues().length, METRIC_COLUMNS.length);
});

test('init-db migrates latency columns for existing databases', () => {
  assert.match(initDbSource, /ensureUsageLatencyColumns/);
  assert.match(initDbSource, /ttft_ms INTEGER/);
  assert.match(initDbSource, /rate_limit JSONB/);
  assert.match(initDbSource, /e2e_ms INTEGER/);
});

test('ensureUsageLatencyColumns only adds missing columns and restores timeouts', async () => {
  const { ensureUsageLatencyColumns } = require('../utils/usage-latency-migration');
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('current_setting')) return { rows: [{ lock_timeout: '5s', statement_timeout: '10s' }] };
      if (sql.includes('pg_attribute')) return { rows: [{ column_name: 'ttft_ms' }, { column_name: 'e2e_ms' }] };
      return { rows: [] };
    },
  };
  await ensureUsageLatencyColumns(client);
  const alter = calls.find(call => call.sql.startsWith('ALTER TABLE usage_records'));
  assert.ok(alter, 'ALTER TABLE must run');
  assert.ok(alter.sql.includes('ADD COLUMN IF NOT EXISTS is_stream BOOLEAN'));
  assert.ok(!alter.sql.includes('ADD COLUMN IF NOT EXISTS ttft_ms'));
  assert.ok(alter.sql.includes('rate_limit JSONB'));
  const restore = calls[calls.length - 1];
  assert.match(restore.sql, /set_config\('lock_timeout'/);
  assert.deepEqual(restore.params, ['5s', '10s']);
});

test('gateway proxies begin attempts and forward upstream observability headers', () => {
  for (const fn of [
    'proxyOpenAI',
    'proxyChatToResponses',
    'proxyAnthropic',
    'proxyAnthropicToAnthropic',
    'proxyOpenAIStreamToAnthropic',
    'proxyOpenAIForResponses',
    'proxyAnthropicForResponses',
  ]) {
    const start = apiSource.indexOf(`async function ${fn}(`);
    assert.ok(start >= 0, `${fn} missing`);
    const next = apiSource.indexOf('\nasync function ', start + 1);
    const block = apiSource.slice(start, next > 0 ? next : start + 12000);
    assert.match(block, /beginAttempt\(/, `${fn} must begin a metrics attempt`);
    assert.match(block, /forwardUpstreamHeaders\(/, `${fn} must forward upstream headers`);
  }
});
