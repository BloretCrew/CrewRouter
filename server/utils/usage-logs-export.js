'use strict';

const { csvEscape } = require('./csv');
const { sourceLabel } = require('./request-source');
const { formatShanghaiDateTime } = require('./timezone');
const { MODEL_NAME_SELECT, readUsageLogsExport } = require('./usage-logs-filter');

const COMMON_SELECT = `
  u.created_at, ${MODEL_NAME_SELECT}, m.upstream_model_id, m.series, p.name AS provider_name,
  ak.key_prefix, ak.name AS key_name, u.oauth_client_id, u.oauth_authorization_id, u.request_type, u.request_source,
  u.tokens_used, u.prompt_tokens, u.completion_tokens, u.cached_tokens, u.cost, u.latency_ms,
  u.is_stream, u.ttft_ms, u.tpot_ms, u.output_tps, u.e2e_ms, u.upstream_processing_ms,
  u.service_tier, u.ip_address, u.requested_model, u.resolved_model, u.response_model,
  u.plugin_meta->'request_semantics' AS request_semantics, u.plugin_meta->>'call_purpose' AS call_purpose,
  u.plugin_meta,
  (to_jsonb(u)->>'cache_creation_tokens') AS cache_creation_tokens,
  (to_jsonb(u)->>'reasoning_tokens') AS reasoning_tokens,
  (to_jsonb(u)->>'queued_ms') AS queued_ms,
  (to_jsonb(u)->>'masking_ms') AS masking_ms,
  (to_jsonb(u)->>'connect_send_ms') AS connect_send_ms,
  (to_jsonb(u)->>'error_message') AS error_message
`;
const ADMIN_SELECT = `${COMMON_SELECT}, us.username, u.user_id, u.plugin_meta`;
const MAX_EXPORT_ROWS = 50000;

function customInstructionsFiles(pluginMeta) {
  const instructions = pluginMeta?.customInstructions;
  if (!Array.isArray(instructions)) return '';
  return instructions.map(item => item?.file).filter(Boolean).map(file => String(file).trim()).join(',');
}

function usageExportColumns(admin) {
  return [
    ['时间', 'created_at', formatShanghaiDateTime],
    ...(admin ? [['用户名', 'username'], ['用户ID', 'user_id']] : []),
    ['模型', 'model_name'],
    ['上游模型ID', 'upstream_model_id'],
    ['系列', 'series'],
    ['供应商', 'provider_name'],
    ['Key前缀', 'key_prefix'],
    ['Key名称', 'key_name'],
    ['OAuth 客户端', 'oauth_client_id'],
    ['OAuth 授权 ID', 'oauth_authorization_id'],
    ['请求类型', 'request_type'],
    ['用途', 'request_semantics', function (value) { return value && typeof value === 'object' ? (value.type || '') : (value || ''); }],
    ['调用来源', 'call_purpose'],
    ['客户端', 'request_source', sourceLabel],
    ['总Token', 'tokens_used', value => value || 0],
    ['输入Token', 'prompt_tokens', value => value || 0],
    ['输出Token', 'completion_tokens', value => value || 0],
    ['缓存Token', 'cached_tokens', value => value || 0],
    ['缓存写Token', 'cache_creation_tokens', value => value || 0],
    ['思考Token', 'reasoning_tokens', value => value || 0],
    ['排队ms', 'queued_ms'],
    ['脱敏ms', 'masking_ms'],
    ['连接发送ms', 'connect_send_ms'],
    ['错误信息', 'error_message'],
    ['积分', 'cost'],
    ['延迟ms', 'latency_ms'],
    ['流式', 'is_stream', value => value == null ? '' : (value ? '是' : '否')],
    ['TTFTms', 'ttft_ms'],
    ['TPOTms', 'tpot_ms'],
    ['输出TPS', 'output_tps'],
    ['E2Ems', 'e2e_ms'],
    ['上游处理ms', 'upstream_processing_ms'],
    ['服务层级', 'service_tier'],
    ['IP', 'ip_address'],
    ...(admin ? [['自定义提示词文件', 'plugin_meta', customInstructionsFiles]] : []),
    ['客户端请求模型', 'requested_model'],
    ['路由模型', 'resolved_model'],
    ['上游响应模型', 'response_model']
  ];
}

function sendUsageLogsCsv(res, rows, { admin = false } = {}) {
  const columns = usageExportColumns(admin);
  const lines = [columns.map(([label]) => csvEscape(label)).join(',')];
  for (const row of rows) {
    lines.push(columns.map(([, field, format]) => csvEscape(format ? format(row[field]) : row[field])).join(','));
  }

  const stamp = formatShanghaiDateTime(new Date()).replace(/[: ]/g, '-');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${admin ? '' : 'my-'}usage-logs-${stamp}.csv"`);
  res.send(`\uFEFF${lines.join('\n')}`);
}

async function sendUsageLogsExport(db, res, filter, requestedLimit, { admin = false } = {}) {
  const limit = Math.min(parseInt(requestedLimit) || MAX_EXPORT_ROWS, MAX_EXPORT_ROWS);
  const { rows } = await readUsageLogsExport(db, filter, admin ? ADMIN_SELECT : COMMON_SELECT, limit);
  sendUsageLogsCsv(res, rows, { admin });
  return rows.length;
}

module.exports = { sendUsageLogsCsv, sendUsageLogsExport };
