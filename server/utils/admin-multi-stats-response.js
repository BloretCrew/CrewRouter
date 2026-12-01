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
    if (!groups.has(key)) groups.set(key, { id, name, requests: 0, tokens: 0, cost: 0 });
    addMetrics(groups.get(key), row);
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
    const key = JSON.stringify([left, right]);
    if (!groups.has(key)) groups.set(key, { left, right, requests: 0, tokens: 0, cost: 0 });
    addMetrics(groups.get(key), row);
  }
  return rank(groups, 50);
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
