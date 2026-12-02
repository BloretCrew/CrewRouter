'use strict';

const { shanghaiDateRange } = require('./timezone');
const { makeProviderUsageSourceSql } = require('./provider-usage-history');

function invalid(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function parseQuotaQuery(query = {}) {
  const scalar = (key) => {
    if (query[key] === undefined || query[key] === '') return undefined;
    if (typeof query[key] !== 'string' && typeof query[key] !== 'number') throw invalid(`无效的筛选参数 ${key}`);
    return String(query[key]);
  };
  const integer = (key, fallback, max) => {
    const raw = scalar(key);
    const value = raw === undefined ? fallback : Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > max) throw invalid(`无效的 ${key}`);
    return value;
  };
  const days = integer('days', 30, 365);
  let { start, end } = shanghaiDateRange(days);
  if (query.start !== undefined || query.end !== undefined) {
    start = scalar('start'); end = scalar('end');
    const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
    if (!valid(start) || !valid(end) || start > end || (Date.parse(end) - Date.parse(start)) / 86400000 >= 365) {
      throw invalid('时间范围需为有效的日期，且不超过 365 天');
    }
  }
  if (query.sort !== undefined || query.order !== undefined) throw invalid('无效的排序参数');
  const result = { start, end, page: integer('page', 1, 1000000), limit: integer('limit', 50, 200) };
  for (const key of ['provider_id', 'account_id', 'kind', 'unit', 'window_key', 'status', 'user_id', 'team_id', 'model_id', 'request_source', 'workspace_path', 'api_key_id']) result[key] = scalar(key);
  if (result.status && !['success', 'partial', 'failed', 'stale'].includes(result.status)) throw invalid('无效的额度状态');
  if (result.kind && !['balance', 'window', 'status'].includes(result.kind)) throw invalid('无效的额度类型');
  return result;
}

function providerQuotaVisibility(providerColumn, userParam) {
  return `EXISTS (
      SELECT 1 FROM providers vp JOIN models vm ON vm.provider = vp.id
      JOIN team_models tm ON tm.model_id = vm.id JOIN user_teams ut ON ut.team_id = tm.team_id
      WHERE vp.id = ${providerColumn} AND vp.enabled = TRUE AND vp.quota_enabled = TRUE
        AND ut.user_id = $${userParam} AND NOT EXISTS (
          SELECT 1 FROM teams ht WHERE ht.id = ut.team_id AND ht.hide_provider_quota = TRUE
        )
    )`;
}

function accountScope(options, scope, userId, params) {
  const conditions = ['TRUE'];
  const bind = value => `$${params.push(value)}`;
  if (scope === 'user') {
    if (userId == null) throw invalid('无效的用户范围');
    conditions.push(providerQuotaVisibility('a.provider_id', params.push(userId)));
  }
  if (options.provider_id) conditions.push(`a.provider_id = ${bind(options.provider_id)}`);
  if (options.account_id) conditions.push(`a.id::text = ${bind(options.account_id)}`);
  return conditions.join(' AND ');
}

function itemScope(options, alias, params) {
  const conditions = [];
  for (const key of ['kind', 'unit', 'window_key']) {
    if (options[key] !== undefined) {
      params.push(options[key]); conditions.push(`${alias}.${key} = $${params.length}`);
    }
  }
  return conditions.length ? ` AND ${conditions.join(' AND ')}` : '';
}

const ACCOUNT_RELATION = `(SELECT qa.id, qa.label, qp.provider_id, qp.active, qp.legacy, qp.last_attempt_at, qp.last_attempt_status, qp.last_valid_at
  FROM provider_quota_accounts qa JOIN provider_quota_account_providers qp ON qp.account_id = qa.id)`;

const DAILY_METRICS = `
  (array_agg(provider_name ORDER BY last_observed_at DESC NULLS LAST))[1] AS provider_name,
  MIN(first_observed_at) AS first_observed_at, MAX(last_observed_at) AS last_observed_at,
  (array_agg(last_total ORDER BY last_observed_at DESC NULLS LAST))[1] AS last_total,
  (array_agg(last_used ORDER BY last_observed_at DESC NULLS LAST))[1] AS last_used,
  (array_agg(last_remaining ORDER BY last_observed_at DESC NULLS LAST))[1] AS last_remaining,
  (array_agg(last_used_percent ORDER BY last_observed_at DESC NULLS LAST))[1] AS last_used_percent,
  (array_agg(quality ORDER BY last_observed_at DESC NULLS LAST))[1] AS quality,
  SUM(observed_consumption) AS observed_consumption, CASE WHEN SUM(anomaly_count) = 0 THEN SUM(percent_change) ELSE NULL END AS percent_change, SUM(anomaly_count) AS anomaly_count,
  SUM(sample_count) AS sample_count, SUM(success_count) AS success_count, SUM(failure_count) AS failure_count`;

const number = value => value == null ? null : Number(value);
function publicItem(row) {
  const item = {};
  for (const key of ['provider_id', 'provider_name', 'account_id', 'label', 'kind', 'unit', 'window_key', 'resets_at', 'observed_at', 'status', 'last_attempt_at', 'last_attempt_status', 'checked_at', 'date']) {
    if (row[key] !== undefined) item[key] = row[key];
  }
  for (const key of ['total', 'used', 'remaining', 'used_percent']) item[key] = number(row[key]);
  for (const key of ['observed_consumption', 'anomaly_count', 'sample_count', 'success_count', 'failure_count', 'percent_change']) if (row[key] !== undefined) item[key] = number(row[key]);
  if (row.quality) {
    const quality = typeof row.quality === 'string' ? JSON.parse(row.quality) : row.quality;
    item.quality = {};
    for (const key of ['cached', 'source', 'precision', 'event', 'last_event', 'interval_start', 'interval_end', 'last_resets_at', 'gap_count', 'reset_count', 'unknown_used', 'legacy', 'duplicate_sample', 'correction']) {
      if (['string', 'number', 'boolean'].includes(typeof quality[key]) || quality[key] === null) item.quality[key] = quality[key];
    }
  }
  return item;
}

const quotaGroupKey = item => JSON.stringify([item.kind, item.unit, item.window_key]);

function groupItems(accounts) {
  const groups = new Map();
  const seen = new Set();
  for (const item of accounts) {
    const identity = JSON.stringify([item.account_id, item.kind, item.unit, item.window_key]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const key = quotaGroupKey(item);
    if (!groups.has(key)) groups.set(key, { kind: item.kind, unit: item.unit, window_key: item.window_key, accounts: 0, total: null, used: null, remaining: null, aggregatable: item.kind === 'balance' && !!item.unit && item.unit !== 'unknown' });
    const group = groups.get(key); group.accounts++;
    if (group.aggregatable) for (const field of ['total', 'used', 'remaining']) {
      if (item[field] != null) group[field] = (group[field] ?? 0) + item[field];
    }
  }
  return [...groups.values()];
}

function summarizeOverviewAccounts(rows, options, contributionByProvider) {
  const accounts = [];
  const allowedProviders = new Set();
  const ids = new Set();
  const selectedMappings = new Map();
  const successful = new Set();
  const failed = new Set();
  const stale = new Set();
  const low = new Set();
  const staleBefore = Date.now() - 86400000;
  const rangeStart = Date.parse(`${options.start}T00:00:00+08:00`);
  let lastObserved = null;
  let latestTime = -Infinity;
  for (const row of rows) {
    const providerId = String(row.provider_id);
    const contribution = contributionByProvider.get(providerId);
    const observedAt = Date.parse(row.observed_at);
    if (options.status === 'stale' && row.observed_at && !(observedAt < staleBefore) && row.last_attempt_status !== 'failed') continue;
    const item = publicItem(row);
    item.status = row.last_attempt_status || row.status || 'unknown';
    item.stale = !row.observed_at || observedAt < staleBefore || observedAt < rangeStart || item.status === 'failed' || item.status === 'error';
    if (options.status === 'stale') item.status = 'stale';
    // Contribution is provider-wide context, not attributable account consumption.
    accounts.push(Object.assign(item, contribution || { requests: 0, tokens: 0, cost: 0 }));
    allowedProviders.add(providerId);
    const accountId = String(item.account_id);
    ids.add(accountId);
    if (options.status) {
      if (!selectedMappings.has(accountId)) selectedMappings.set(accountId, new Set());
      selectedMappings.get(accountId).add(providerId);
    }
    if (!item.stale && (item.status === 'success' || item.status === 'partial')) successful.add(item.account_id);
    if (item.status === 'failed' || item.status === 'error') failed.add(item.account_id);
    if (item.stale) stale.add(item.account_id);
    if (item.used_percent >= 90 || item.remaining === 0) low.add(item.account_id);
    if (row.observed_at && observedAt > latestTime) {
      latestTime = observedAt;
      lastObserved = row.observed_at;
    }
  }
  const summary = { accounts: ids.size, providers: allowedProviders.size, success: successful.size,
    failed: failed.size, stale: stale.size, low: low.size };
  return { accounts, allowedProviders, selectedMappings, summary, lastObserved };
}

function collectOverviewTrend(historyRows) {
  const trend = [];
  const seenProvidersByDay = new Set();
  const rowsBySeries = new Map();
  const previousEndBySeries = new Map();
  const consumptionByGroup = new Map();
  const coverageRow = historyRows.at(-1);
  const firstObserved = coverageRow?.date === null ? coverageRow.first_observed_at : null;
  let samples = 0;
  let gaps = 0;
  let currentDate;
  function summarizeDay() {
    for (const [series, row] of rowsBySeries) {
      const previousEnd = previousEndBySeries.get(series);
      const quality = row.quality || {};
      if ((quality.last_event || quality.event) === 'gap' ||
          (previousEnd !== undefined && Date.parse(row.first_observed_at || row.observed_at) - previousEnd > 86400000)) gaps++;
      previousEndBySeries.set(series, Date.parse(row.observed_at));
      samples += Number(row.sample_count || 0);
      if (row.observed_consumption != null) {
        const groupKey = quotaGroupKey(row);
        consumptionByGroup.set(groupKey, (consumptionByGroup.get(groupKey) ?? 0) + Number(row.observed_consumption));
      }
    }
    rowsBySeries.clear();
  }
  for (const row of historyRows) {
    if (row.date === null) break;
    if (row.date !== currentDate) {
      summarizeDay();
      seenProvidersByDay.clear();
      currentDate = row.date;
    }
    const providerSeries = JSON.stringify([row.account_id, row.kind, row.unit, row.window_key, row.provider_id]);
    if (seenProvidersByDay.has(providerSeries)) continue;
    seenProvidersByDay.add(providerSeries);
    trend.push(publicItem(row));
    rowsBySeries.set(JSON.stringify([row.account_id, row.kind, row.unit, row.window_key]), row);
  }
  summarizeDay();
  return { trend, firstObserved, samples, gaps, consumptionByGroup };
}

function validateUsageScope(options, scope, userId) {
  if (scope !== 'user') return;
  if (userId == null) throw invalid('无效的用户范围');
  if (options.user_id || options.team_id) throw invalid('无效的用户关联筛选');
}

async function queryUsageContribution(pool, options, scope, userId) {
  validateUsageScope(options, scope, userId);
  const params = [options.start, options.end];
  const conditions = [];
  const bind = value => { params.push(value); return `$${params.length}`; };
  let userParam;
  let providerParam;
  if (scope === 'user') {
    userParam = params.push(userId);
    conditions.push(providerQuotaVisibility('u.provider_id', userParam));
    conditions.push('EXISTS (SELECT 1 FROM provider_quota_account_providers qp WHERE qp.provider_id = u.provider_id)');
  }
  for (const [key, column] of Object.entries({ provider_id: 'u.provider_id', user_id: 'u.user_id', model_id: 'u.model_id', api_key_id: 'u.api_key_id', request_source: "COALESCE(NULLIF(u.request_source, ''), 'unknown')" })) {
    if (!options[key]) continue;
    if (key === 'user_id') userParam = params.push(options[key]);
    else if (key === 'provider_id') providerParam = params.push(options[key]);
    else conditions.push(`${column} = ${bind(options[key])}`);
  }
  if (options.team_id) conditions.push(`EXISTS (SELECT 1 FROM users usr WHERE usr.id = u.user_id AND usr.team_id = ${bind(options.team_id)})`);
  const includeWorkspace = Boolean(options.workspace_path);
  if (includeWorkspace) conditions.push(`u.workspace_path = ${bind(options.workspace_path)}`);
  const result = await pool.query(`SELECT u.provider_id, u.agg_date::text AS date,
    SUM(u.request_count)::bigint AS requests, COALESCE(SUM(u.tokens_used), 0)::bigint AS tokens, COALESCE(SUM(u.cost), 0)::numeric AS cost
    FROM ${makeProviderUsageSourceSql({ bounded: true, userParam, providerParam, includeWorkspace })} u ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    GROUP BY u.provider_id, u.agg_date ORDER BY date`, params);
  return result.rows.map(row => ({ provider_id: row.provider_id, date: row.date, requests: Number(row.requests), tokens: Number(row.tokens), cost: Number(row.cost) }));
}

function summarizeUsageContribution(usage) {
  const contributionByProvider = new Map();
  for (const row of usage) {
    const providerId = String(row.provider_id);
    const total = contributionByProvider.get(providerId) || { requests: 0, tokens: 0, cost: 0 };
    total.requests += row.requests;
    total.tokens += row.tokens;
    total.cost += row.cost;
    contributionByProvider.set(providerId, total);
  }
  return contributionByProvider;
}

async function queryProviderQuotaOverview(pool, query, scope = 'admin', userId) {
  const options = parseQuotaQuery(query);
  validateUsageScope(options, scope, userId);
  const canQueryInParallel = typeof pool.connect === 'function' && typeof pool.totalCount === 'number';
  const contributionFiltered = ['user_id', 'team_id', 'model_id', 'request_source', 'workspace_path', 'api_key_id'].some(key => options[key]);
  const usageQuery = queryUsageContribution(pool, options, scope, userId);
  const resolvedUsage = contributionFiltered || !canQueryInParallel ? await usageQuery : null;
  const filteredContribution = contributionFiltered ? summarizeUsageContribution(resolvedUsage) : null;
  const contributingProviders = filteredContribution ? [...filteredContribution.keys()] : null;
  const [usage, latest, independentHistory] = await Promise.all([
    resolvedUsage ?? usageQuery,
    queryOverviewLatest(pool, options, scope, userId, contributingProviders),
    options.status || !canQueryInParallel ? null : queryOverviewTrend(pool, options, scope, userId, { contributingProviders }),
  ]);
  const { accounts, allowedProviders, selectedMappings, summary, lastObserved } =
    summarizeOverviewAccounts(latest, options, filteredContribution || summarizeUsageContribution(usage));
  const historyRows = independentHistory ?? await queryOverviewTrend(pool, options, scope, userId, {
    selectedMappings: options.status ? selectedMappings : null,
    contributingProviders: options.status ? null : contributingProviders,
  });
  const { trend, firstObserved, gaps, samples, consumptionByGroup } = collectOverviewTrend(historyRows);
  const coverage = {
    start: options.start, end: options.end, timezone: 'Asia/Shanghai',
    first_observed_at: firstObserved,
    started_at: firstObserved,
    last_observed_at: lastObserved,
    gaps, gap_threshold_hours: 24, gap_semantics: 'observed_sampling_intervals_not_exact_consumption',
    samples,
    usage_source: 'provider_usage_daily_agg_and_unarchived_records', usage_complete: false,
    caveats: ['请求贡献按供应商去重；账户行中的请求贡献不可相加。', '额度观测可能包含平台外使用，不等同于账单；仅余额且同类型、单位、窗口可汇总。', '请求关联覆盖已归档和保留明细；启用归档前已删除的历史不可恢复，筛选后的额度为上下文，不是分摊成本。']
  };
  return {
    summary,
    groups: groupItems(accounts).map(group => ({
      ...group,
      observed_consumption: group.aggregatable ? consumptionByGroup.get(quotaGroupKey(group)) ?? null : null
    })), accounts, trend, usage_trend: usage.filter(row => allowedProviders.has(String(row.provider_id))), coverage
  };
}

function scopeContributingProviders(providerIds, params) {
  return providerIds ? ` AND a.provider_id = ANY($${params.push(providerIds)}::text[])` : '';
}

async function queryOverviewLatest(pool, options, scope, userId, contributingProviders) {
  if (contributingProviders?.length === 0) return [];
  const params = [options.start, options.end];
  const permission = accountScope(options, scope, userId, params);
  const contributionFilter = scopeContributingProviders(contributingProviders, params);
  const dailyItemFilter = itemScope(options, 'fd', [...params]);
  const rawItemFilter = itemScope(options, 'oi', params);
  const itemJoin = rawItemFilter ? 'JOIN' : 'LEFT JOIN';
  const endExclusive = "(($2::date + INTERVAL '1 day') AT TIME ZONE 'Asia/Shanghai')";
  if (options.status && options.status !== 'stale') { params.push(options.status); }
  const statusFilter = options.status && options.status !== 'stale' ? `WHERE last_attempt_status = $${params.length}` : '';
  const { rows } = await pool.query(`WITH eligible_mappings AS MATERIALIZED (
    SELECT * FROM (
      SELECT a.id AS account_id, a.provider_id, a.label,
        COALESCE(attempt.checked_at, CASE WHEN a.last_attempt_at < ${endExclusive} THEN a.last_attempt_at END) AS last_attempt_at,
        COALESCE(attempt.status, CASE WHEN a.last_attempt_at < ${endExclusive} THEN a.last_attempt_status END) AS last_attempt_status
      FROM ${ACCOUNT_RELATION} a
      LEFT JOIN LATERAL (
        SELECT o0.checked_at, o0.status FROM provider_quota_observations o0
        WHERE o0.account_id = a.id AND o0.provider_id = a.provider_id AND o0.checked_at < ${endExclusive}
        ORDER BY o0.checked_at DESC, o0.id DESC LIMIT 1
      ) attempt ON TRUE
      WHERE a.active = TRUE AND a.legacy = FALSE AND $1::date <= $2::date AND ${permission}${contributionFilter}
    ) mappings ${statusFilter}
  ), account_observations AS MATERIALIZED (
    SELECT accounts.account_id, COALESCE(o.provider_name, fallback.provider_name) AS provider_name,
      i.kind, i.unit, i.window_key, i.total, i.used, i.remaining, i.used_percent, i.resets_at, i.quality,
      COALESCE(i.observed_at, o.observed_at, fallback.last_observed_at) AS observed_at,
      CASE WHEN o.id IS NOT NULL THEN o.status WHEN fallback.last_observed_at IS NOT NULL THEN 'success' ELSE 'unknown' END AS status
    FROM (SELECT DISTINCT account_id FROM eligible_mappings) accounts
    LEFT JOIN LATERAL (
      SELECT o1.id, o1.provider_name, o1.observed_at, o1.status FROM provider_quota_observations o1
      WHERE o1.account_id = accounts.account_id AND o1.status IN ('success', 'partial')
        AND EXISTS (SELECT 1 FROM provider_quota_observation_items vi WHERE vi.observation_id = o1.id)
        AND o1.observed_at < ${endExclusive}
      ORDER BY o1.observed_at DESC, o1.id DESC LIMIT 1
    ) o ON TRUE
    LEFT JOIN LATERAL (
      SELECT d0.provider_name, d0.last_observed_at FROM provider_quota_daily_agg d0
      WHERE d0.account_id = accounts.account_id AND d0.date <= $2::date AND d0.kind != 'status'
      ORDER BY d0.last_observed_at DESC NULLS LAST LIMIT 1
    ) fallback ON TRUE
    ${itemJoin} LATERAL (
      SELECT DISTINCT ON (candidate.kind, candidate.unit, candidate.window_key) candidate.* FROM (
        SELECT oi.kind, oi.unit, oi.window_key, oi.total, oi.used, oi.remaining, oi.used_percent, oi.resets_at, oi.observed_at, oi.quality, vo.checked_at AS sample_checked_at, oi.id AS sample_order
        FROM provider_quota_observation_items oi JOIN provider_quota_observations vo ON vo.id = oi.observation_id
        WHERE oi.account_id = accounts.account_id AND vo.status IN ('success','partial')
          AND oi.observed_at < ${endExclusive}${rawItemFilter}
        UNION ALL
        SELECT fd.kind, fd.unit, fd.window_key, fd.last_total, fd.last_used, fd.last_remaining, fd.last_used_percent,
          (fd.quality->>'last_resets_at')::timestamptz, fd.last_observed_at, fd.quality, NULL::timestamptz AS sample_checked_at, 0::bigint AS sample_order
        FROM provider_quota_daily_agg fd WHERE fd.account_id = accounts.account_id
          AND fd.date <= $2::date AND fd.kind != 'status' AND fd.last_observed_at IS NOT NULL${dailyItemFilter}
      ) candidate ORDER BY candidate.kind, candidate.unit, candidate.window_key, candidate.observed_at DESC NULLS LAST, candidate.sample_checked_at DESC NULLS LAST, candidate.sample_order DESC
    ) i ON TRUE
  )
    SELECT mapping.provider_id, COALESCE(p.name, observation.provider_name) AS provider_name,
      mapping.account_id, mapping.label, observation.kind, observation.unit, observation.window_key,
      observation.total, observation.used, observation.remaining, observation.used_percent, observation.resets_at, observation.quality,
      observation.observed_at, observation.status, mapping.last_attempt_at, mapping.last_attempt_status
    FROM eligible_mappings mapping JOIN account_observations observation USING (account_id)
    LEFT JOIN providers p ON p.id = mapping.provider_id
    ORDER BY mapping.provider_id, mapping.account_id, observation.kind, observation.window_key`, params);
  return rows;
}

async function queryOverviewTrend(pool, options, scope, userId, { selectedMappings, contributingProviders }) {
  if (selectedMappings?.size === 0 || contributingProviders?.length === 0) return [];
  const params = [options.start, options.end];
  const permission = accountScope(options, scope, userId, params);
  const trendFilter = itemScope(options, 'd', params);
  let selectedJoin = '';
  if (selectedMappings) {
    const accountIds = [];
    const providerIds = [];
    for (const [accountId, providers] of selectedMappings) {
      for (const providerId of providers) {
        accountIds.push(accountId);
        providerIds.push(providerId);
      }
    }
    selectedJoin = `JOIN unnest($${params.push(accountIds)}::uuid[], $${params.push(providerIds)}::text[]) AS selected(account_id, provider_id)
      ON selected.account_id = a.id AND selected.provider_id = a.provider_id`;
  }
  const contributionFilter = scopeContributingProviders(contributingProviders, params);
  const { rows } = await pool.query(`WITH scoped_accounts AS MATERIALIZED (
    SELECT a.id, a.provider_id, a.label FROM ${ACCOUNT_RELATION} a ${selectedJoin} WHERE ${permission}${contributionFilter}
  ), daily AS (
    SELECT d.account_id, d.date, d.kind, d.unit, d.window_key, ${DAILY_METRICS}
    FROM provider_quota_daily_agg d
    WHERE d.date >= $1::date AND d.date <= $2::date AND d.kind != 'status'${trendFilter}
      AND EXISTS (SELECT 1 FROM scoped_accounts a WHERE a.id = d.account_id)
    GROUP BY d.account_id, d.date, d.kind, d.unit, d.window_key
  ), historical_coverage AS (
    SELECT MIN(earliest.first_observed_at) AS first_observed_at
    FROM (SELECT DISTINCT id FROM scoped_accounts) accounts
    JOIN LATERAL (
      SELECT d.first_observed_at FROM provider_quota_daily_agg d
      WHERE d.account_id = accounts.id AND d.kind != 'status' AND d.first_observed_at IS NOT NULL${trendFilter}
      ORDER BY d.first_observed_at LIMIT 1
    ) earliest ON TRUE
  )
    SELECT a.provider_id, a.id AS account_id, d.date::text AS date, d.kind, d.unit, d.window_key,
    d.last_total AS total, d.last_used AS used, d.last_remaining AS remaining, d.last_used_percent AS used_percent,
    d.last_observed_at AS observed_at, COALESCE(p.name, d.provider_name) AS provider_name, a.label, d.observed_consumption, d.anomaly_count, d.sample_count, d.success_count, d.failure_count, d.quality,
    d.percent_change, d.first_observed_at
    FROM daily d JOIN scoped_accounts a ON a.id = d.account_id LEFT JOIN providers p ON p.id = a.provider_id
    UNION ALL
    SELECT NULL AS provider_id,NULL AS account_id,NULL AS date,NULL AS kind,NULL AS unit,NULL AS window_key,
      NULL AS total,NULL AS used,NULL AS remaining,NULL AS used_percent,NULL AS observed_at,NULL AS provider_name,NULL AS label,
      NULL AS observed_consumption,NULL AS anomaly_count,NULL AS sample_count,NULL AS success_count,NULL AS failure_count,
      NULL AS quality,NULL AS percent_change,h.first_observed_at
    FROM historical_coverage h
    ORDER BY date NULLS LAST, account_id`, params);
  return rows;
}

async function queryProviderQuotaHistory(pool, query, scope = 'admin', userId) {
  const options = parseQuotaQuery(query);
  if (['user_id', 'team_id', 'model_id', 'request_source', 'workspace_path', 'api_key_id'].some(key => options[key])) throw invalid('无效的历史关联筛选');
  const params = [options.start, options.end];
  const permission = accountScope(options, scope, userId, params);
  const filters = itemScope(options, 'i', params);
  if (options.status) params.push(options.status);
  const where = `${permission} AND o.checked_at >= ($1::date AT TIME ZONE 'Asia/Shanghai')
    AND o.checked_at < (($2::date + INTERVAL '1 day') AT TIME ZONE 'Asia/Shanghai')${filters}${options.status ? (options.status === 'stale' ? ` AND o.observed_at < NOW() - INTERVAL '1 day' AND $${params.length}::text = 'stale'` : ` AND o.status = $${params.length}`) : ''}`;
  const { rows } = await pool.query(`WITH matched AS MATERIALIZED (
    SELECT o.id AS observation_id,i.id AS item_id,o.checked_at,i.kind,i.unit,i.window_key
    FROM provider_quota_observations o JOIN ${ACCOUNT_RELATION} a ON a.id = o.account_id AND a.provider_id = o.provider_id
    LEFT JOIN provider_quota_observation_items i ON i.observation_id = o.id WHERE ${where}
  ), page_keys AS (
    SELECT * FROM matched ORDER BY checked_at DESC,observation_id DESC,kind,unit,window_key
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  ), page_rows AS (
    SELECT page_keys.observation_id, o.provider_id, o.provider_name, o.account_id, a.label,
      page_keys.checked_at, o.observed_at, o.status, page_keys.kind, page_keys.unit, page_keys.window_key,
      i.total, i.used, i.remaining, i.used_percent, i.resets_at
    FROM page_keys JOIN provider_quota_observations o ON o.id=page_keys.observation_id
    JOIN provider_quota_accounts a ON a.id=o.account_id
    LEFT JOIN provider_quota_observation_items i ON i.id=page_keys.item_id
  )
    SELECT totals.matched_total, page_rows.*
    FROM (SELECT COUNT(*) AS matched_total FROM matched) totals LEFT JOIN page_rows ON TRUE
    ORDER BY page_rows.checked_at DESC, page_rows.observation_id DESC, page_rows.kind, page_rows.unit, page_rows.window_key
  `, [...params, options.limit, (options.page - 1) * options.limit]);
  return {
    rows: rows.filter(row => row.observation_id != null).map(row => ({ observation_id: row.observation_id, ...publicItem(row) })),
    total: Number(rows[0].matched_total),
    page: options.page,
    limit: options.limit,
  };
}

module.exports = { invalid, parseQuotaQuery, accountScope, publicItem, groupItems, queryUsageContribution, queryProviderQuotaOverview, queryProviderQuotaHistory };
