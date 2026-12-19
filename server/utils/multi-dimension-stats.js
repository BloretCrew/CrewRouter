'use strict';

const { buildSeriesIndex, resolveModelSeriesIcon } = require('./model-series');

function projectDimension(column) {
  const path = `NULLIF(TRIM(${column}), '')`;
  return { label: '项目', value: `COALESCE(${path}, '__unknown__')`, name: `COALESCE(${path}, '未识别项目')` };
}

const DIMENSIONS = Object.freeze({
  user: { label: '成员', value: 'u.user_id', name: "COALESCE(usr.username, '未知成员')" },
  team: { label: 'Team', value: 'usr.team_id', name: "COALESCE(t.name, '未分配 Team')" },
  project: projectDimension('uma.workspace_path'),
  source: { label: '客户端', value: "COALESCE(NULLIF(u.request_source, ''), 'unknown')", name: "COALESCE(NULLIF(u.request_source, ''), 'unknown')" },
  model: {
    label: '模型',
    value: 'u.model_id',
    name: "COALESCE(NULLIF(COALESCE(exact_model.name, upstream_model.name), ''), u.model_id, '未知模型')",
    series: 'COALESCE(exact_model.series, upstream_model.series)',
    iconUrl: 'COALESCE(exact_model.icon_url, upstream_model.icon_url)',
    seriesIconUrl: 'COALESCE(exact_series.icon_url, upstream_series.icon_url)',
    upstreamModelId: 'COALESCE(exact_model.upstream_model_id, upstream_model.upstream_model_id)',
    alias: 'COALESCE(exact_model.alias, upstream_model.alias)',
    providerName: "COALESCE(exact_provider.name, upstream_provider.name)",
    providerBaseUrl: 'COALESCE(exact_provider.base_url, upstream_provider.base_url)'
  },
  provider: { label: '供应商', value: 'u.provider_id', name: "COALESCE(NULLIF(p.name, ''), '未知供应商')" },
  key: { label: '密钥', value: 'u.api_key_id', name: "COALESCE(NULLIF(ak.name, ''), '未识别密钥')" }
});
const { invalid, parseQuotaQuery, queryProviderQuotaOverview } = require('./provider-quota-stats');
const { makeProviderUsageSourceSql } = require('./provider-usage-history');
const QUOTA_DIMENSIONS = Object.freeze(['provider', 'account', 'kind', 'unit', 'window', 'date']);
const QUOTA_METRICS = Object.freeze(['total', 'used', 'remaining', 'used_percent', 'observed_consumption', 'percent_change']);

const METRICS = Object.freeze({ requests: 'COUNT(*)', tokens: 'COALESCE(SUM(u.tokens_used), 0)', cost: 'COALESCE(SUM(u.cost), 0)' });

function parseSelection(query, scope) {
  const raw = query.dimensions === undefined ? 'model' : query.dimensions;
  const dimensions = typeof raw === 'string' ? raw.split(',').map(s => s.trim()) : [];
  if (!dimensions.length || dimensions.length > Object.keys(DIMENSIONS).length ||
      new Set(dimensions).size !== dimensions.length ||
      dimensions.some(d => !Object.hasOwn(DIMENSIONS, d) || (scope === 'user' && (d === 'user' || d === 'team')))) {
    throw new Error('请选择有效且不同的维度');
  }
  const metric = query.metric === undefined ? 'requests' : query.metric;
  if (!Object.hasOwn(METRICS, metric)) throw new Error('无效的统计指标');
  if (query.start !== undefined || query.end !== undefined) {
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
    if (!validDate(query.start) || !validDate(query.end) || query.start > query.end ||
        (Date.parse(query.end) - Date.parse(query.start)) / 86400000 > 365) {
      throw new Error('时间范围需为有效的日期，且不超过 365 天');
    }
    return { dimensions, metric, start: query.start, end: query.end };
  }
  const days = Number(query.days === undefined ? 30 : query.days);
  if (typeof query.days === 'object' || query.days === '' || !Number.isInteger(days) || days < 1 || days > 365) throw new Error('时间范围需为 1 至 365 天');
  return { dimensions, metric, days };
}

function buildMemberQuotaEstimate(rows, dimensions, metric, quota, providerTotals = []) {
  const userIndex = dimensions.indexOf('user');
  const providerIndex = dimensions.indexOf('provider');
  if (userIndex < 0 || providerIndex < 0) return null;
  const estimateDimensions = dimensions.filter(key => key !== 'provider');
  const estimateIndexes = estimateDimensions.map(key => dimensions.indexOf(key));
  const providerNames = new Map(quota.accounts.map(account => [String(account.provider_id), account.provider_name || account.provider_id]));
  const requestByProvider = new Map();
  const totalsByProvider = new Map();
  const effectiveProviderTotals = providerTotals.length ? providerTotals : rows;
  const providerTotalDimensionIndex = providerTotals.length ? 0 : providerIndex;
  for (const row of effectiveProviderTotals) {
    const providerId = row[`value_${providerTotalDimensionIndex}`];
    const amount = Number(row[metric] || 0);
    requestByProvider.set(String(providerId), (requestByProvider.get(String(providerId)) || 0) + amount);
  }
  for (const account of quota.accounts) {
    const providerId = String(account.provider_id);
    const kind = account.kind === 'window' || account.unit === 'percent' ? 'window' : 'balance';
    const value = kind === 'window' ? account.used_percent : account.used;
    const normalized = kind === 'window' ? value : Number(account.total) > 0 && value != null ? Number(value) / Number(account.total) * 100 : null;
    if (value == null || normalized == null || !Number.isFinite(Number(normalized))) continue;
    const key = JSON.stringify([providerId, kind, account.unit || 'unknown', kind === 'window' ? account.window_key || '' : '']);
    if (!totalsByProvider.has(key)) totalsByProvider.set(key, { provider_id: providerId, provider_name: providerNames.get(providerId), kind, unit: account.unit || 'unknown', window_key: account.window_key || '', total: 0, actual_value: 0, normalized: 0, accounts: new Set() });
    const group = totalsByProvider.get(key);
    const accountId = String(account.account_id ?? `${providerId}:${account.label || ''}`);
    if (group.accounts.has(accountId)) continue;
    group.accounts.add(accountId);
    if (kind === 'balance') {
      group.total += Number(account.total || 0);
      group.actual_value += Number(value);
      group.normalized = group.total > 0 ? group.actual_value / group.total * 100 : 0;
    } else {
      group.normalized = Math.max(group.normalized, Number(normalized));
      group.actual_value = group.actual_value == 0 ? Number(value) : Math.max(group.actual_value, Number(value));
    }
  }
  const estimates = new Map();
  const metricLabel = metric === 'requests' ? '请求' : metric === 'tokens' ? 'Token' : '积分';
  for (const row of rows) {
    const providerId = String(row[`value_${providerIndex}`]);
    const userId = String(row[`value_${userIndex}`] ?? 'unknown');
    const providerTotal = requestByProvider.get(providerId) || 0;
    if (!providerTotal) continue;
    for (const group of totalsByProvider.values()) {
      if (group.provider_id !== providerId) continue;
      const share = Number(row[metric] || 0) / providerTotal;
      const categoryValues = estimateIndexes.map(index => row[`value_${index}`]);
      const key = JSON.stringify([categoryValues, providerId, group.kind, group.unit, group.window_key]);
      if (!estimates.has(key)) estimates.set(key, {
        user_id: row[`value_${userIndex}`], user_name: row[`name_${userIndex}`] || '未知成员',
        category_dimensions: estimateDimensions,
        category_values: categoryValues,
        category_labels: estimateIndexes.map(index => row[`name_${index}`] || '未分类'),
        kind: group.kind, unit: group.unit, window_key: group.window_key,
        estimated_percent: 0, estimated_value: 0,
        actual_provider_value: group.actual_value, actual_provider_total: group.total,
        provider_id: providerId, provider_name: group.provider_name, providers: new Set(),
        share_basis: metric, share_label: metricLabel
      });
      const estimate = estimates.get(key);
      estimate.estimated_percent += group.normalized * share;
      estimate.estimated_value += group.actual_value * share;
      estimate.providers.add(group.provider_name);
    }
  }
  return [...estimates.values()].map(item => ({ ...item, providers: [...item.providers], method: 'provider_usage_share_estimate', caveat: '按同一供应商下的成员请求贡献比例估算；不是实际个人额度账单。' }));
}

async function queryMultiDimensionStats(pool, query, scope, userId) {
  const source = query.data_source || query.source || 'usage';
  if (!['usage', 'quota', 'provider_quota', 'association'].includes(source)) throw invalid('无效的分析数据源');
  if (source === 'quota' || source === 'provider_quota') return queryQuotaDimensions(pool, query, scope, userId);
  const association = source === 'association';
  const { dimensions, metric, days, start, end } = parseSelection(query, scope);
  const filters = parseQuotaQuery(query);
  if (['kind', 'unit', 'window_key', 'status', 'account_id'].some(key => filters[key]) && source === 'usage') throw invalid('无效的请求统计额度筛选');
  const project = association ? projectDimension('u.workspace_path') : DIMENSIONS.project;
  const includeWorkspace = dimensions.includes('project') || Boolean(filters.workspace_path);
  const selected = dimensions.map((key, index) => {
    const { value, name, series, iconUrl, seriesIconUrl, upstreamModelId, alias, providerName, providerBaseUrl } = key === 'project' ? project : DIMENSIONS[key];
    return { key, value, name, series, iconUrl, seriesIconUrl, upstreamModelId, alias, providerName, providerBaseUrl, index };
  });
  const modelIndexes = selected.filter(item => item.series || item.iconUrl || item.seriesIconUrl).map(item => item.index);
  const columns = selected.flatMap(({ value, name, series, iconUrl, seriesIconUrl, upstreamModelId, alias, providerName, providerBaseUrl, index }) => [
    `${value} AS value_${index}`,
    `${name} AS name_${index}`,
    ...(series ? [`${series} AS model_series_${index}`] : []),
    ...(iconUrl ? [`${iconUrl} AS model_icon_url_${index}`] : []),
    ...(seriesIconUrl ? [`${seriesIconUrl} AS model_series_icon_url_${index}`] : []),
    ...(upstreamModelId ? [`${upstreamModelId} AS model_upstream_model_id_${index}`] : []),
    ...(alias ? [`${alias} AS model_alias_${index}`] : []),
    ...(providerName ? [`${providerName} AS model_provider_name_${index}`] : []),
    ...(providerBaseUrl ? [`${providerBaseUrl} AS model_provider_base_url_${index}`] : [])
  ]);
  const groups = [...new Set(selected.flatMap(({ value, name, series, iconUrl, seriesIconUrl, upstreamModelId, alias, providerName, providerBaseUrl }) => [
    value, name, series, iconUrl, seriesIconUrl, upstreamModelId, alias, providerName, providerBaseUrl
  ].filter(Boolean)))];
  const conditions = association ? [] : start
    ? ["u.created_at >= $1::date AND u.created_at < ($2::date + INTERVAL '1 day')"]
    : ["u.created_at >= NOW() - ($1::int * INTERVAL '1 day')"];
  const estimateMode = query.quota_mode === 'member_estimate' || query.quota_estimate_internal === 'true';
  const aggregationLimit = estimateMode && dimensions.includes('user') ? 10000 : 30;
  const params = association ? [filters.start, filters.end] : start ? [start, end] : [days];
  const sourceOptions = { bounded: true, includeWorkspace: dimensions.includes('project') };
  const sourceFilters = { user_id: 'userParam', provider_id: 'providerParam', model_id: 'modelParam', api_key_id: 'apiKeyParam', request_source: 'requestSourceParam', workspace_path: 'workspaceParam' };
  if (scope === 'user') {
    params.push(userId);
    if (association) sourceOptions.userParam = params.length;
    else conditions.push(`u.user_id = $${params.length}`);
  }
  if (scope === 'user' && (filters.user_id || filters.team_id)) throw invalid('无效的用户关联筛选');
  for (const [key, column] of Object.entries({ provider_id: 'u.provider_id', model_id: 'u.model_id', user_id: 'u.user_id', team_id: 'usr.team_id', api_key_id: 'u.api_key_id', request_source: DIMENSIONS.source.value, workspace_path: project.value })) {
    if (!filters[key]) continue;
    params.push(filters[key]);
    if (association && sourceFilters[key]) sourceOptions[sourceFilters[key]] = params.length;
    else conditions.push(`${column} = $${params.length}`);
  }
  const usageSource = association ? makeProviderUsageSourceSql(sourceOptions) : 'usage_records';
  const requestCount = association ? 'SUM(u.request_count)' : METRICS.requests;
  const sortMetric = metric === 'requests' ? requestCount : METRICS[metric];
  const ordering = query.quota_estimate_internal === 'true' && dimensions.includes('user')
    ? 'ORDER BY 1' : `ORDER BY ${sortMetric} DESC LIMIT ${aggregationLimit}`;
  const joins = [];
  if (dimensions.includes('user') || dimensions.includes('team') || filters.team_id) joins.push('LEFT JOIN users usr ON usr.id = u.user_id');
  if (dimensions.includes('team')) joins.push('LEFT JOIN teams t ON t.id = usr.team_id');
  if (dimensions.includes('provider')) joins.push('LEFT JOIN providers p ON p.id = u.provider_id');
  if (dimensions.includes('key')) joins.push('LEFT JOIN api_keys ak ON ak.id = u.api_key_id AND ak.user_id = u.user_id');
  if (dimensions.includes('model')) joins.push(`LEFT JOIN models exact_model ON exact_model.id = u.model_id
    LEFT JOIN LATERAL (
      SELECT candidate.id, candidate.name, candidate.series, candidate.icon_url,
        candidate.upstream_model_id, candidate.alias, candidate.provider
      FROM models candidate
      WHERE exact_model.id IS NULL AND candidate.provider = u.provider_id AND candidate.upstream_model_id = u.model_id
      ORDER BY candidate.id
      LIMIT 1
    ) upstream_model ON TRUE
    LEFT JOIN series exact_series ON LOWER(TRIM(exact_series.name)) = LOWER(TRIM(exact_model.series))
    LEFT JOIN series upstream_series ON LOWER(TRIM(upstream_series.name)) = LOWER(TRIM(upstream_model.series))
    LEFT JOIN providers exact_provider ON exact_provider.id = exact_model.provider
    LEFT JOIN providers upstream_provider ON upstream_provider.id = upstream_model.provider`);
  if (!association && includeWorkspace) joins.push('LEFT JOIN usage_message_analysis uma ON uma.usage_id = u.id');
  const usageSql = `
    SELECT ${columns.join(', ')}, ${requestCount}::int AS requests,
      COALESCE(SUM(u.tokens_used), 0)::bigint AS tokens,
      COALESCE(SUM(u.cost), 0)::numeric AS cost
    FROM ${usageSource} u
    ${joins.join('\n    ')}
    ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    GROUP BY ${groups.join(', ')}
    ${ordering}
  `;
  const wantsMemberEstimate = query.quota_mode === 'member_estimate' && dimensions.includes('user');
  const estimateDimensions = wantsMemberEstimate ? [...new Set([...dimensions, 'provider'])] : null;
  const estimationPromise = wantsMemberEstimate
    ? queryMultiDimensionStats(pool, { ...query, dimensions: estimateDimensions.join(','), include_quota: undefined, quota_mode: undefined, quota_estimate_internal: 'true' }, scope, userId)
    : null;
  const [result, quota] = await Promise.all([
    pool.query(usageSql, params),
    source === 'association' || query.include_quota === 'true' ? queryProviderQuotaOverview(pool, query, scope, userId) : Promise.resolve(null)
  ]);
  let quotaMode = null;
  if (wantsMemberEstimate && quota) {
    const estimateQuery = await estimationPromise;
    const estimateRows = estimateQuery.rows.map(row => Object.fromEntries(estimateDimensions.flatMap((key, index) => [
      [`value_${index}`, row.values[index]], [`name_${index}`, row.labels[index]]
    ]).concat([[metric, row[metric]]])));
    const providerIndex = estimateDimensions.indexOf('provider');
    const providerTotalsMap = new Map();
    estimateRows.forEach(row => {
      const providerId = String(row[`value_${providerIndex}`]);
      providerTotalsMap.set(providerId, (providerTotalsMap.get(providerId) || 0) + Number(row[metric] || 0));
    });
    const providerTotals = [...providerTotalsMap].map(([providerId, amount]) => ({ value_0: providerId, [metric]: amount }));
    const estimateTruncated = estimateQuery.rows.length >= 10000;
    quotaMode = buildMemberQuotaEstimate(estimateRows, estimateDimensions, metric, quota, providerTotals);
    if (estimateTruncated && quotaMode.length) {
      quotaMode.truncated = true;
      quotaMode.caveat = '估算组合达到 10000 条安全上限，结果可能不完整；请按 Team、供应商或项目缩小筛选范围。';
    }
  }
  const rows = result.rows.map(row => ({
    labels: selected.map(({ index }) => row[`name_${index}`]),
    values: selected.map(({ index }) => row[`value_${index}`]),
    ...(modelIndexes.some(index => row[`model_series_${index}`] || row[`model_icon_url_${index}`] || row[`model_series_icon_url_${index}`]) ? {
      modelIcons: Object.fromEntries(modelIndexes.map(index => {
        const model = {
          id: row[`value_${index}`],
          model_id: row[`value_${index}`],
          name: row[`name_${index}`],
          series: row[`model_series_${index}`],
          icon_url: row[`model_icon_url_${index}`] || '',
          series_icon_url: row[`model_series_icon_url_${index}`] || '',
          upstream_model_id: row[`model_upstream_model_id_${index}`] || '',
          alias: row[`model_alias_${index}`] || '',
          provider_name: row[`model_provider_name_${index}`] || '',
          provider_base_url: row[`model_provider_base_url_${index}`] || ''
        };
        return [index, {
          id: model.id,
          model_id: model.model_id,
          name: model.name,
          series: model.series,
          icon_url: model.icon_url,
          series_icon_url: model.series_icon_url,
          upstream_model_id: model.upstream_model_id,
          alias: model.alias,
          provider_name: model.provider_name,
          provider_base_url: model.provider_base_url
        }];
      }))
    } : {}),
    requests: Number(row.requests), tokens: Number(row.tokens), cost: Number(row.cost)
  }));
  const iconModels = rows.flatMap(row => Object.values(row.modelIcons || {}));
  if (iconModels.length) {
    let seriesIndex = new Map();
    try {
      const seriesResult = await pool.query('SELECT name, icon_url FROM series');
      seriesIndex = buildSeriesIndex(seriesResult.rows || []);
    } catch (_) {}
    for (const model of iconModels) {
      model.series_icon_url = resolveModelSeriesIcon(model, { seriesIndex });
    }
  }
  return {
    ...(quota ? { data_source: source, provider_quota: quota, quota_context: 'independent_provider_accounts_not_additive' } : {}),
    ...(quotaMode ? { quota_mode: 'member_estimate', quota_estimates: Array.isArray(quotaMode) ? quotaMode : [], quota_estimate_status: quotaMode.truncated ? 'truncated' : 'ok', quota_estimate_caveat: quotaMode.caveat } : {}),
    dimensions, metric,
    rows
  };
}

async function queryQuotaDimensions(pool, query, scope, userId) {
  const raw = query.dimensions === undefined ? 'provider' : query.dimensions;
  const dimensions = typeof raw === 'string' ? raw.split(',').map(s => s.trim()) : [];
  const metric = query.metric || 'remaining';
  if (!dimensions.length || new Set(dimensions).size !== dimensions.length || dimensions.some(d => !QUOTA_DIMENSIONS.includes(d))) throw invalid('请选择有效且不同的额度维度');
  if (!QUOTA_METRICS.includes(metric)) throw invalid('无效的额度指标');
  if (['used_percent', 'percent_change'].includes(metric) && !dimensions.includes('account')) throw invalid('无效的使用率组合：必须选择额度账户');
  if (query.status && dimensions.includes('date')) throw invalid('无效的趋势状态筛选：每日聚合包含全部查询状态');
  const quota = await queryProviderQuotaOverview(pool, query, scope, userId);
  const items = dimensions.includes('date') || ['observed_consumption', 'percent_change'].includes(metric) ? quota.trend : quota.accounts;
  const fields = { provider: 'provider_id', account: 'account_id', kind: 'kind', unit: 'unit', window: 'window_key', date: 'date' };
  const groups = new Map();
  const seen = new Set();
  for (const item of items) {
    const identity = JSON.stringify([item.account_id, item.kind, item.unit, item.window_key, item.date]);
    // A shared account exposed through multiple providers must count once per selected provider group.
    const selectedValues = dimensions.map(d => item[fields[d]]);
    const contributionIdentity = JSON.stringify([identity, selectedValues]);
    if (seen.has(contributionIdentity)) continue;
    seen.add(contributionIdentity);
    const additive = !['used_percent', 'percent_change'].includes(metric) && item.kind === 'balance' && !!item.unit && item.unit !== 'unknown';
    const key = JSON.stringify([selectedValues, item.kind, item.unit, item.window_key, additive ? null : item.account_id]);
    if (!groups.has(key)) groups.set(key, {
      labels: dimensions.map(d => d === 'provider' ? (item.provider_name || item.provider_id) : d === 'account' ? (item.label || item.account_id) : item[fields[d]]),
      values: selectedValues, value: null, kind: item.kind, unit: item.unit, window_key: item.window_key,
      account_id: dimensions.includes('account') || !additive ? item.account_id : null,
      account_ids: [], invalid_percent_change: false, aggregatable: additive, observed_at: item.observed_at, status: item.status,
      quality: item.quality, coverage: { start: quota.coverage.start, end: quota.coverage.end }
    });
    const group = groups.get(key);
    if (metric === 'percent_change' && (Number(item.anomaly_count || 0) > 0 || ['reset', 'gap', 'backfill', 'adjustment'].includes(item.quality?.last_event || item.quality?.event))) group.invalid_percent_change = true;
    if (!group.account_ids.includes(item.account_id)) group.account_ids.push(item.account_id);
    if (item[metric] != null) {
      if (additive) group.value = (group.value ?? 0) + Number(item[metric]);
      else if (!dimensions.includes('date') && metric === 'percent_change') group.value = (group.value ?? 0) + Number(item[metric]);
      else if (group.value === null || Date.parse(item.observed_at) >= Date.parse(group.observed_at)) group.value = Number(item[metric]);
    }
    if (Date.parse(item.observed_at) > Date.parse(group.observed_at)) group.observed_at = item.observed_at;
  }
  const rows = [...groups.values()].map(group => {
    if (group.invalid_percent_change) { group.value = null; group.quality = { ...group.quality, percent_change_unavailable: true }; }
    delete group.invalid_percent_change;
    return group;
  }).sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
  return { dimensions, metric, data_source: 'quota', rows, provider_quota: quota, coverage: quota.coverage };
}

module.exports = { DIMENSIONS, METRICS, QUOTA_DIMENSIONS, QUOTA_METRICS, parseSelection, buildMemberQuotaEstimate, queryQuotaDimensions, queryMultiDimensionStats };
