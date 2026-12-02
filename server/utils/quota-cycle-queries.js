'use strict';

const stats = require('./provider-quota-stats');
const { DIMENSIONS, FACT_FILTERS, numericFields, summarize, filterFacts, captureCoverage, buildReport } = require('./quota-cycle-report');
const { transaction, selectPreferredAttempts, requestFacts, readCsvFacts, readIntervalTotals,
  readIntervalTotalsAndVersions, loadRequestSamples } = require('./quota-cycle-read');

const CYCLE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const READ_SNAPSHOT = 'ISOLATION LEVEL REPEATABLE READ READ ONLY';
const EXPORT_PAGE_LIMIT = 10000;
const CSV_LIMIT_MESSAGE = 'CSV导出超过安全上限，请使用JSON游标分段导出';

function parseQuery(query = {}, scope) {
  if (scope === 'user' && (query.user_id || query.team_id)) throw stats.invalid('无效的用户关联筛选');
  const options = stats.parseQuotaQuery({ ...query, status: undefined });
  if (query.status && !['active', 'exhausted_pending_reconciliation', 'complete', 'reset_before_exhaustion', 'partial', 'adjusted', 'invalidated'].includes(query.status)) throw stats.invalid('无效的周期状态');
  if (query.version != null && (!/^\d+$/.test(String(query.version)) || Number(query.version) < 1)) throw stats.invalid('无效的报告版本');
  if (query.dimension && !DIMENSIONS.includes(query.dimension)) throw stats.invalid('无效的报告维度');
  return { ...options, status: query.status, version: query.version && Number(query.version), dimension: query.dimension };
}
function scopeSql(options, scope, userId, params) {
  const permission = stats.accountScope(options, scope, userId, params);
  return `EXISTS(SELECT 1 FROM provider_quota_accounts qa JOIN provider_quota_account_providers qp ON qp.account_id=qa.id
    CROSS JOIN LATERAL (SELECT qa.id,qp.provider_id) a WHERE qa.id=c.account_id AND ${permission})`;
}
async function queryQuotaCycles(db, query = {}, scope = 'admin', userId) {
  const options = parseQuery(query, scope), params = [options.start, options.end];
  const conditions = [scopeSql(options, scope, userId, params), "c.started_at < (($2::date+INTERVAL '1 day') AT TIME ZONE 'Asia/Shanghai')", "COALESCE(c.ended_at,'infinity'::timestamptz)>=($1::date AT TIME ZONE 'Asia/Shanghai')"];
  for (const key of ['kind', 'unit', 'window_key', 'status']) if (options[key] != null) { params.push(options[key]); conditions.push(`c.${key === 'status' ? 'state' : key}=$${params.length}`); }
  const { rows } = await db.query(`WITH matches AS (
    SELECT c.id,c.started_at FROM quota_cycles c WHERE ${conditions.join(' AND ')}
  ), page AS (
    SELECT id,started_at FROM matches ORDER BY started_at DESC,id LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  ) SELECT tally.total,c.* FROM (SELECT COUNT(*)::int AS total FROM matches) tally
    LEFT JOIN page ON TRUE LEFT JOIN quota_cycles c ON c.id=page.id
    ORDER BY page.started_at DESC,page.id`, [...params, options.limit, (options.page - 1) * options.limit]);
  return { rows: rows.flatMap(({ total, ...cycle }) => cycle.id ? [cycle] : []), total: rows[0].total, page: options.page, limit: options.limit };
}
function cycleNotFound() {
  const error = new Error('额度周期不存在或无权限');
  error.status = 404;
  return error;
}

function cycleLookup(id, query, scope, userId) {
  const options = parseQuery(query, scope), cycleId = String(id), params = [cycleId];
  const permission = scopeSql(options, scope, userId, params);
  if (cycleId.length !== 36 || !CYCLE_ID.test(cycleId)) throw cycleNotFound();
  return { options, params, permission };
}

async function readAuthorizedCycle(db, { options, params, permission }) {
  const { rows: [cycle] } = await db.query(`SELECT c.* FROM quota_cycles c WHERE c.id=$1 AND ${permission}`, params);
  if (!cycle) throw cycleNotFound();
  return { cycle, options };
}

async function queryQuotaCycle(db, id, query = {}, scope = 'admin', userId) {
  const lookup = cycleLookup(id, query, scope, userId);
  const snapshot = await transaction(db, client => readQuotaCycleReport(client, lookup, scope, userId), READ_SNAPSHOT);
  if (Object.hasOwn(snapshot, 'savedReport')) return snapshot.savedReport;
  const { cycle, facts, quota, contributionUser, versions } = snapshot;
  const result = buildReport(cycle, quota, filterFacts(facts, lookup.options), {
    userId: contributionUser, dimension: lookup.options.dimension, coverage: captureCoverage(facts),
  });
  if (versions) result.versions = versions;
  return result;
}

async function readQuotaCycleReport(db, lookup, scope, userId) {
  const { options, params, permission } = lookup;
  if (scope === 'admin' && options.version) {
    const { rows: [saved] } = await db.query(`SELECT history.version,history.report FROM quota_cycles c
      LEFT JOIN quota_cycle_reports history ON history.cycle_id=c.id AND history.version=$${params.length + 1}
      WHERE c.id=$1 AND ${permission}`, [...params, options.version]);
    if (!saved) throw cycleNotFound();
    if (saved.version == null) throw stats.invalid('报告版本不存在');
    return { savedReport: saved.report };
  }
  const { cycle } = await readAuthorizedCycle(db, lookup);
  if (scope === 'user' && options.version && options.version !== cycle.version) throw stats.invalid('个人贡献仅提供当前对账版本');
  const contributionUser = scope === 'user' ? userId : null;
  const facts = await requestFacts(db, cycle.id, contributionUser);
  const metadata = scope === 'admin' ? await readIntervalTotalsAndVersions(db, cycle.id) : { quota: await readIntervalTotals(db, cycle.id) };
  return { cycle, facts, contributionUser, ...metadata };
}
async function queryQuotaIntervals(db, id, query = {}, scope = 'admin', userId) {
  const { options, params, permission } = cycleLookup(id, query, scope, userId);
  const personal = scope === 'user';
  const limitParam = params.push(options.limit);
  const offsetParam = params.push((options.page - 1) * options.limit);
  const userParam = personal ? params.push(String(userId)) : null;
  const { rows } = await db.query(`WITH authorized AS (
    SELECT c.id FROM quota_cycles c WHERE c.id=$1 AND ${permission}
  ) SELECT tally.total,page.*${personal ? ',contribution.facts' : ''}
    FROM authorized CROSS JOIN LATERAL (
      SELECT COUNT(*)::int AS total FROM quota_change_intervals WHERE cycle_id=authorized.id
    ) tally LEFT JOIN LATERAL (
      SELECT * FROM quota_change_intervals WHERE cycle_id=authorized.id ORDER BY sequence LIMIT $${limitParam} OFFSET $${offsetParam}
    ) page ON TRUE
    ${personal ? `LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('attempt_id',attempt_id,'snapshot',snapshot,'relation',relation) ORDER BY attempt_id) AS facts
      FROM quota_interval_requests WHERE interval_id=page.id AND snapshot->>'user_id'=$${userParam}
    ) contribution ON TRUE` : ''}
    ORDER BY page.sequence`, params);
  if (!rows.length) throw cycleNotFound();
  const intervals = rows.flatMap(({ total, facts, ...interval }) => {
    if (!interval.id) return [];
    if (personal) {
      interval.quality = { attribution: 'observed_interval_not_request_cost' };
      interval.summary = summarize(filterFacts(facts ?? [], options));
    }
    return [interval];
  });
  return { rows: intervals, total: rows[0].total, page: options.page, limit: options.limit };
}
async function queryQuotaRequests(db, id, query = {}, scope = 'admin', userId) {
  const lookup = cycleLookup(id, query, scope, userId);
  const expectedVersion = query.expected_version;
  if (expectedVersion == null) return readQuotaRequests(db, lookup, scope, userId);
  if (!/^[1-9]\d*$/.test(String(expectedVersion)) || !Number.isSafeInteger(Number(expectedVersion))) {
    throw stats.invalid('无效的报告版本');
  }
  return transaction(db, client => readQuotaRequests(client, lookup, scope, userId, Number(expectedVersion)), READ_SNAPSHOT);
}

async function readQuotaRequests(db, { options, params: lookupParams, permission }, scope, userId, expectedVersion) {
  const params = [...lookupParams];
  const conditions = ['cycle_id=$1'];
  if (expectedVersion != null) conditions.push(`authorized.version=$${params.push(expectedVersion)}::bigint`);
  if (scope==='user') { params.push(String(userId)); conditions.push(`snapshot->>'user_id'=$${params.length}`); }
  for (const [key,field] of Object.entries(FACT_FILTERS)) {
    if (options[key]) { params.push(options[key]); conditions.push(`snapshot->>'${field}'=$${params.length}`); }
  }
  const matches = selectPreferredAttempts({
    columns: ",snapshot->>'started_at' AS started_at", joins: 'CROSS JOIN authorized', conditions,
  });
  const selected = await db.query(`WITH authorized AS (
    SELECT c.version,to_regclass('request_quota_samples') IS NOT NULL AS has_samples
    FROM quota_cycles c WHERE c.id=$1 AND ${permission}
  ), matches AS (
    ${matches}
  ), page AS (
    SELECT * FROM matches ORDER BY started_at DESC,attempt_id LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  ) SELECT authorized.version,authorized.has_samples,tally.total,page.attempt_id,detail.snapshot,detail.relation,links.intervals
    FROM authorized CROSS JOIN (SELECT COUNT(*)::int AS total FROM matches) tally
    LEFT JOIN page ON TRUE LEFT JOIN quota_interval_requests detail USING (interval_id,attempt_id)
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('interval_id',interval_id,'relation',relation,'version',version) ORDER BY interval_id) AS intervals
      FROM quota_interval_requests WHERE cycle_id=$1 AND attempt_id=page.attempt_id
    ) links ON TRUE
    ORDER BY page.started_at DESC,page.attempt_id`, [...params, options.limit, (options.page - 1) * options.limit]);
  const [first] = selected.rows;
  if (!first) throw cycleNotFound();
  if (expectedVersion != null && expectedVersion !== first.version) {
    const error = new Error('报告版本已变化，请刷新后重试导出');
    error.status = 409;
    throw error;
  }
  const { total } = first;
  const paged = selected.rows.flatMap(({ attempt_id, snapshot, relation, intervals }) =>
    attempt_id ? [{ attempt_id, snapshot, relation, intervals: intervals ?? [] }] : []);
  const samples = first.has_samples && paged.length ? await loadRequestSamples(db, paged.map(row => row.attempt_id)) : null;
  for (const row of paged) {
    row.samples = samples?.get(row.attempt_id) ?? row.snapshot.quota_samples ?? [];
  }
  return { rows: paged, total, page: options.page, limit: options.limit };
}
async function exportQuotaCycle(db, id, query = {}, scope = 'admin', userId) {
  if (query.format && !['json', 'csv'].includes(query.format)) throw stats.invalid('无效的导出格式');
  const lookup = cycleLookup(id, query, scope, userId);
  const { cycle, allFacts, contributionUser, quota, cursor } = await transaction(
    db, client => readQuotaCycleExport(client, lookup, query, scope, userId), READ_SNAPSHOT,
  );
  if (query.format === 'csv') {
    if (allFacts.length > EXPORT_PAGE_LIMIT) throw stats.invalid(CSV_LIMIT_MESSAGE);
    return formatQuotaCycleCsv(allFacts);
  }
  const facts = filterFacts(allFacts, lookup.options);
  const payload = buildReport(cycle, quota, facts, { userId: contributionUser, coverage: captureCoverage(allFacts) });
  const rows = facts.slice(cursor, cursor + EXPORT_PAGE_LIMIT).map(row => ({ ...row, samples: row.snapshot.quota_samples || [] }));
  const total = facts.length;
  const nextOffset = cursor + rows.length;
  const complete = nextOffset >= total;
  const requests = { rows, total, offset: cursor, limit: EXPORT_PAGE_LIMIT };
  const metadata = { complete, next_cursor: complete ? null : String(nextOffset), safe_cap: EXPORT_PAGE_LIMIT,
    total, version: cycle.version, expected_version: cycle.version };
  return { ...payload, requests, export_paged: !complete, export: metadata };
}

async function readQuotaCycleExport(db, lookup, query, scope, userId) {
  const { cycle, options } = await readAuthorizedCycle(db, lookup);
  if (options.version && options.version !== cycle.version) throw stats.invalid('不支持历史版本导出，请查看历史报告');
  const expectedVersion = query.expected_version ?? query.version;
  if (expectedVersion != null && (!/^[1-9]\d*$/.test(String(expectedVersion)) || Number(expectedVersion) !== cycle.version)) throw stats.invalid('报告版本已变化，请刷新后重试导出');
  const cursor = query.cursor == null ? 0 : Number(query.cursor);
  if (!Number.isInteger(cursor) || cursor < 0) throw stats.invalid('无效的导出游标');
  if (cursor && expectedVersion == null) throw stats.invalid('继续导出需要expected_version绑定报告版本');
  if (cursor && query.format === 'csv') throw stats.invalid(CSV_LIMIT_MESSAGE);
  const contributionUser = scope === 'user' ? userId : null;
  const csv = query.format === 'csv';
  const allFacts = csv ? await readCsvFacts(db, cycle.id, contributionUser, options, EXPORT_PAGE_LIMIT + 1)
    : await requestFacts(db, cycle.id, contributionUser);
  const quota = csv ? null : await readIntervalTotals(db, cycle.id);
  return { cycle, allFacts, contributionUser, quota, cursor };
}

function formatQuotaCycleCsv(rows) {
  const fields = ['attempt_id', 'relation', 'user_id', 'team_id', 'model', 'project_id', 'source', 'api_key_id', 'session_id', 'status', ...numericFields];
  const cell = value => { let text = String(value ?? ''); if (/^[=+@\-\t\r]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return [fields.join(','), ...rows.map(row => fields.map(field => cell(row[field] ?? row.snapshot[field])).join(','))].join('\n');
}

function registerQuotaCycleRoutes(router, db, middleware, scope) {
  for (const [suffix, handler] of [['', queryQuotaCycles], ['/:id', queryQuotaCycle], ['/:id/intervals', queryQuotaIntervals], ['/:id/requests', queryQuotaRequests], ['/:id/export', exportQuotaCycle]]) {
    router.get(`/stats/provider-quota/cycles${suffix}`, ...middleware, async (req, res) => {
      try {
        const userId = scope === 'user' ? req.authUser.id : undefined;
        const result = suffix ? await handler(db, req.params.id, req.query, scope, userId) : await handler(db, req.query, scope, userId);
        if (typeof result === 'string') return res.type('text/csv').attachment('quota-cycle.csv').send(result);
        res.json(result);
      } catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : '服务器错误' }); }
    });
  }
}

module.exports = { queryQuotaCycles, queryQuotaCycle, queryQuotaIntervals, queryQuotaRequests, exportQuotaCycle, registerQuotaCycleRoutes };
