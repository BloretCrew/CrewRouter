'use strict';

const { sourceLabel } = require('./request-source');

const LABEL_FIELDS = {
  user_id: 'user_name', team_id: 'team_name', model_id: 'model_name', provider_id: 'provider_name'
};

function addMetrics(total, row) {
  total.requests += Number(row.requests || 0);
  total.tokens += Number(row.tokens || 0);
  total.cost += Number(row.cost || 0);
}

function rank(groups, limit) {
  return [...groups.values()].sort((left, right) => right.requests - left.requests).slice(0, limit);
}

function aggregate(rows, field) {
  const groups = new Map();
  for (const row of rows) {
    const name = row[LABEL_FIELDS[field] || field];
    const id = row[field] ?? `unknown:${name}`;
    const key = String(id);
    if (!groups.has(key)) {
      const group = { id, name, requests: 0, tokens: 0, cost: 0 };
      if (field === 'model_id') {
        if (row.model_id != null) group.model_id = row.model_id;
        if (row.model_series) group.model_series = row.model_series;
        if (row.model_icon_url) group.model_icon_url = row.model_icon_url;
        if (row.model_upstream_model_id) group.model_upstream_model_id = row.model_upstream_model_id;
        if (row.model_alias) group.model_alias = row.model_alias;
        if (row.model_provider_name) group.model_provider_name = row.model_provider_name;
        if (row.model_provider_base_url) group.model_provider_base_url = row.model_provider_base_url;
        if (row.series_icon_url) group.series_icon_url = row.series_icon_url;
      }
      groups.set(key, group);
    }
    const group = groups.get(key);
    if (field === 'model_id') {
      if (row.series_icon_url && !group.series_icon_url) group.series_icon_url = row.series_icon_url;
    }
    addMetrics(group, row);
  }
  return rank(groups, 20);
}

function relationLabel(row, field) {
  if (field === 'request_source') return sourceLabel(row[field]) || '未知客户端';
  return row[LABEL_FIELDS[field] || field] || (field === 'workspace_path' ? '未识别项目' : '未知');
}

function relation(rows, leftField, rightField) {
  const groups = new Map();
  for (const row of rows) {
    const left = relationLabel(row, leftField);
    const right = relationLabel(row, rightField);
    const leftKey = leftField === 'model_id' ? String(row.model_id ?? `unknown:${left}`) : left;
    const rightKey = rightField === 'model_id' ? String(row.model_id ?? `unknown:${right}`) : right;
    const key = JSON.stringify([leftKey, rightKey]);
    if (!groups.has(key)) {
      const group = {
        left, right, requests: 0, tokens: 0, cost: 0,
        ...((leftField === 'model_id' || rightField === 'model_id') && row.series_icon_url ? { series_icon_url: row.series_icon_url } : {}),
        ...(leftField === 'model_id' && row.series_icon_url ? { leftIconUrl: row.series_icon_url } : {}),
        ...(rightField === 'model_id' && row.series_icon_url ? { rightIconUrl: row.series_icon_url } : {})
      };
      groups.set(key, group);
    }
    const group = groups.get(key);
    if (leftField === 'model_id') fillRelationModelMeta(group, row, 'left', row.model_id == null ? null : row.model_id);
    if (rightField === 'model_id') fillRelationModelMeta(group, row, 'right', row.model_id == null ? null : row.model_id);
    if ((leftField === 'model_id' || rightField === 'model_id') && row.series_icon_url && !group.series_icon_url) {
      group.series_icon_url = row.series_icon_url;
    }
    if (leftField === 'model_id' && row.series_icon_url && !group.leftIconUrl) group.leftIconUrl = row.series_icon_url;
    if (rightField === 'model_id' && row.series_icon_url && !group.rightIconUrl) group.rightIconUrl = row.series_icon_url;
    addMetrics(group, row);
  }
  return rank(groups, 50);
}

function hasRelationModelMeta(row) {
  return Boolean(row.model_series || row.model_icon_url || row.series_icon_url || row.model_alias
    || row.model_upstream_model_id || row.model_provider_name || row.model_provider_base_url);
}

function relationModelMeta(row) {
  return {
    series: row.model_series || '',
    upstream_model_id: row.model_upstream_model_id || '',
    alias: row.model_alias || '',
    provider_name: row.model_provider_name || '',
    provider_base_url: row.model_provider_base_url || '',
    icon_url: row.model_icon_url || '',
    series_icon_url: row.series_icon_url || '',
    legacyIconUrl: row.series_icon_url || row.model_icon_url || ''
  };
}

function fillRelationModelMeta(group, row, side, modelId) {
  if (!hasRelationModelMeta(row)) return;
  const meta = relationModelMeta(row);
  if (modelId != null && group[`${side}Id`] == null) group[`${side}Id`] = modelId;
  if (meta.series && !group[`${side}Series`]) group[`${side}Series`] = meta.series;
  if (meta.upstream_model_id && !group[`${side}UpstreamModelId`]) group[`${side}UpstreamModelId`] = meta.upstream_model_id;
  if (meta.alias && !group[`${side}Alias`]) group[`${side}Alias`] = meta.alias;
  if (meta.provider_name && !group[`${side}ProviderName`]) group[`${side}ProviderName`] = meta.provider_name;
  if (meta.provider_base_url && !group[`${side}ProviderBaseUrl`]) group[`${side}ProviderBaseUrl`] = meta.provider_base_url;
  if (meta.icon_url && !group[`${side}ModelIconUrl`]) group[`${side}ModelIconUrl`] = meta.icon_url;
  if (meta.series_icon_url && !group[`${side}SeriesIconUrl`]) group[`${side}SeriesIconUrl`] = meta.series_icon_url;
  if (meta.legacyIconUrl && !group[`${side}IconUrl`]) group[`${side}IconUrl`] = meta.legacyIconUrl;
}

function attachQuotaAccounts(rows, accounts) {
  const byProvider = new Map();
  for (const { provider_id, account_id } of accounts) {
    if (!byProvider.has(provider_id)) byProvider.set(provider_id, new Set());
    byProvider.get(provider_id).add(account_id);
  }
  for (const [providerId, ids] of byProvider) byProvider.set(providerId, [...ids]);
  return rows.map(row => ({ ...row, quota_account_ids: byProvider.get(row.provider_id) || [] }));
}

function buildAdminMultiStatsResponse(summary, rows, providerQuota) {
  return {
    ...(providerQuota ? { unavailable_dimensions: ['plugin', 'latency'], provider_quota: providerQuota, quota_context: 'independent_provider_accounts_not_additive' } : {}),
    summary,
    combinations: providerQuota ? attachQuotaAccounts(rows, providerQuota.accounts) : rows,
    dimensions: {
      users: aggregate(rows, 'user_id'), teams: aggregate(rows, 'team_id'),
      projects: aggregate(rows, 'workspace_path'),
      models: aggregate(rows, 'model_id').map(row => ({ ...row, name: row.name || '未知模型' })),
      providers: aggregate(rows, 'provider_id').map(row => ({ ...row, name: row.name || '未知供应商' })),
      sources: aggregate(rows, 'request_source').map(row => ({ ...row, name: sourceLabel(row.name) || '未知客户端' })),
      plugins: aggregate(rows, 'plugin_dim').filter(row => !['__none__', '__unavailable__'].includes(row.id)).map(row => ({ ...row, name: row.name || row.id }))
    },
    relationships: {
      user_model: relation(rows, 'user_id', 'model_id'),
      team_model: relation(rows, 'team_id', 'model_id'),
      project_source: relation(rows, 'workspace_path', 'request_source'),
      model_provider: relation(rows, 'model_id', 'provider_id'),
      user_project: relation(rows, 'user_id', 'workspace_path')
    },
    caveats: ['Team 按成员当前归属统计；项目未完成消息分析的记录归入未识别项目。']
  };
}

module.exports = { buildAdminMultiStatsResponse };
