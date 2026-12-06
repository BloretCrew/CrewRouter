'use strict';

const { normalizedUsageSourceSql } = require('./usage-request-source-sql');

const UNKNOWN_WORKSPACE = '__unknown__';
const WORKSPACE_PATH = "NULLIF(TRIM(analysis.workspace_path), '')";
const USAGE_FIELDS = {
  agg_date: 'u.created_at::date',
  user_id: 'COALESCE(u.user_id, 0)',
  provider_id: "COALESCE(u.provider_id, '')",
  model_id: "COALESCE(u.model_id, '')",
  api_key_id: 'COALESCE(u.api_key_id, 0)',
  request_source: normalizedUsageSourceSql('u.request_source'),
  workspace_path: `COALESCE(${WORKSPACE_PATH}, '${UNKNOWN_WORKSPACE}')`,
  tokens_used: 'COALESCE(u.tokens_used, 0)',
  cost: 'COALESCE(u.cost, 0)',
};

const METRIC_FIELDS = ['tokens_used', 'cost'];
const DIMENSION_FIELDS = Object.keys(USAGE_FIELDS).filter(field => !METRIC_FIELDS.includes(field));

const WORKSPACE_JOIN = 'LEFT JOIN usage_message_analysis analysis ON analysis.usage_id = u.id';

const UNARCHIVED_USAGE = 'NOT EXISTS (SELECT 1 FROM provider_usage_archived pa WHERE pa.usage_id = u.id)';

function normalizedUsageColumns(fields) {
  return fields.map(field => `${USAGE_FIELDS[field]} AS ${field}`).join(', ');
}

// 归档账本只标记仍有明细的请求，每日聚合保存清理后仍需查询的分析维度。
async function ensureProviderUsageHistory(client) {
  await client.query(`
    SELECT pg_advisory_xact_lock(hashtextextended('provider-usage-history-schema', 0));
    SELECT pg_advisory_xact_lock(hashtextextended('usage-daily-history', 0));
    CREATE TABLE IF NOT EXISTS provider_usage_archived (
      usage_id BIGINT PRIMARY KEY, archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS provider_usage_daily_agg (
      agg_date DATE NOT NULL, user_id INTEGER NOT NULL, provider_id VARCHAR(100) NOT NULL,
      model_id VARCHAR(100) NOT NULL, api_key_id INTEGER NOT NULL, request_source TEXT NOT NULL,
      workspace_path TEXT NOT NULL, request_count BIGINT NOT NULL DEFAULT 0,
      tokens_used BIGINT NOT NULL DEFAULT 0, cost NUMERIC NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS provider_usage_daily_agg_workspace_key
      ON provider_usage_daily_agg (agg_date,user_id,provider_id,model_id,api_key_id,request_source,md5(workspace_path));
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'provider_usage_daily_agg'::regclass AND conname = 'provider_usage_daily_agg_pkey') THEN
        ALTER TABLE provider_usage_daily_agg DROP CONSTRAINT provider_usage_daily_agg_pkey;
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS idx_provider_usage_user_date ON provider_usage_daily_agg(user_id,agg_date);
    CREATE INDEX IF NOT EXISTS idx_provider_usage_provider_date ON provider_usage_daily_agg(provider_id,agg_date);
  `);
}

async function archiveProviderUsage(client, { ids, start, end } = {}) {
  if (!ids && (!start || !end)) throw new Error('归档需要请求 ID 或日期范围');
  if (ids && !ids.length) return { rows: 0 };
  const where = ids ? 'u.id = ANY($1::bigint[])'
    : "u.created_at >= $1::date AND u.created_at < ($2::date + INTERVAL '1 day')";
  const params = ids ? [ids] : [start, end];
  // 碰撞必须回滚整个归档，避免把不同工作区合并。
  const result = await client.query(`WITH newly_archived AS (
    INSERT INTO provider_usage_archived(usage_id)
    SELECT u.id FROM usage_records u WHERE ${where} AND ${UNARCHIVED_USAGE}
    ON CONFLICT DO NOTHING RETURNING usage_id
  ), source AS (
    SELECT ${normalizedUsageColumns(Object.keys(USAGE_FIELDS))}
    FROM newly_archived n JOIN usage_records u ON u.id=n.usage_id
    ${WORKSPACE_JOIN}
  ) INSERT INTO provider_usage_daily_agg
    (agg_date,user_id,provider_id,model_id,api_key_id,request_source,workspace_path,request_count,tokens_used,cost)
    SELECT agg_date,user_id,provider_id,model_id,api_key_id,request_source,workspace_path,
      COUNT(*),SUM(tokens_used),SUM(cost) FROM source GROUP BY 1,2,3,4,5,6,7
    ON CONFLICT (agg_date,user_id,provider_id,model_id,api_key_id,request_source,md5(workspace_path))
    DO UPDATE SET workspace_path=CASE WHEN provider_usage_daily_agg.workspace_path = EXCLUDED.workspace_path
        THEN provider_usage_daily_agg.workspace_path ELSE NULL END,
      request_count=provider_usage_daily_agg.request_count+EXCLUDED.request_count,
      tokens_used=provider_usage_daily_agg.tokens_used+EXCLUDED.tokens_used,
      cost=provider_usage_daily_agg.cost+EXCLUDED.cost`, params);
  return { rows: result.rowCount || 0 };
}

// 聚合与尚未归档的请求互斥，避免清理前后重复计数。
function makeProviderUsageSourceSql({
  bounded = false, userParam, providerParam, modelParam, apiKeyParam, requestSourceParam, workspaceParam, includeWorkspace = true,
} = {}) {
  const archived = bounded ? ['agg_date >= $1::date', 'agg_date <= $2::date'] : [];
  const live = bounded ? ["u.created_at >= $1::date", "u.created_at < ($2::date + INTERVAL '1 day')"] : [];
  for (const [column, position, type, missing] of [
    ['user_id', userParam, 'int', '0'], ['provider_id', providerParam, 'text', "''"],
    ['model_id', modelParam, 'text', "''"], ['api_key_id', apiKeyParam, 'int', '0'],
  ]) {
    if (position === undefined) continue;
    const parameter = usageParameter(position, type);
    archived.push(`${column} = ${parameter}`);
    live.push(`(u.${column} = ${parameter} OR (${parameter} = ${missing} AND u.${column} IS NULL))`);
  }
  if (requestSourceParam !== undefined) {
    const source = usageParameter(requestSourceParam, 'text');
    archived.push(`(request_source = ${source} OR (${source} = 'unknown' AND request_source = ''))`);
    live.push(`(u.request_source = ${source} OR (${source} = 'unknown' AND (u.request_source IS NULL OR u.request_source = '')))`);
  }
  if (workspaceParam !== undefined) {
    const workspace = usageParameter(workspaceParam, 'text');
    archived.push(`workspace_path = ${workspace}`);
    live.push(`((analysis.workspace_path IS NOT NULL AND ${WORKSPACE_PATH} = ${workspace})
      OR (${workspace} = '${UNKNOWN_WORKSPACE}' AND ${WORKSPACE_PATH} IS NULL))`);
  }
  live.push(UNARCHIVED_USAGE);
  const dimensions = includeWorkspace ? DIMENSION_FIELDS : DIMENSION_FIELDS.filter(field => field !== 'workspace_path');
  const joinWorkspace = includeWorkspace || workspaceParam !== undefined;
  return `(SELECT ${dimensions.join(', ')}, request_count, ${METRIC_FIELDS.join(', ')} FROM provider_usage_daily_agg
    ${archived.length ? `WHERE ${archived.join(' AND ')}` : ''}
    UNION ALL
    SELECT ${normalizedUsageColumns(dimensions)}, 1::bigint AS request_count, ${normalizedUsageColumns(METRIC_FIELDS)}
    FROM usage_records u ${joinWorkspace ? WORKSPACE_JOIN : ''}
    WHERE ${live.join(' AND ')})`;
}

function usageParameter(position, type) {
  if (!Number.isSafeInteger(position) || position < 1) throw new TypeError('无效的用量筛选参数位置');
  return `$${position}::${type}`;
}

module.exports = { ensureProviderUsageHistory, archiveProviderUsage, makeProviderUsageSourceSql };
