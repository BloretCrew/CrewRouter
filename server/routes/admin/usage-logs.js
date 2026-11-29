'use strict';

// 管理端 子路由：usage-logs

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { formatShanghaiDateTime } = require('../../utils/timezone');
const { buildUsageLogsFilter, MODEL_NAME_SELECT } = require('../../utils/usage-logs-filter');
const { aggregateMessageStats, analyzeMessages } = require('../../utils/message-analysis');
const {
  normalizeProviderKeyEntries,
  getPrimaryApiKey,
  getApiKeySelectMode,
  normalizeKeysInput,
  toStorageFields,
  countProviderApiKeys
} = require('../../utils/provider-keys');
const {
  normalizeProviderEndpoints,
  countProviderEndpoints,
  normalizeEndpointsInput
} = require('../../utils/provider-endpoints');

const { ensureKeyModeColumn } = require('./shared');

// 获取用量日志过滤：见 utils/usage-logs-filter
function csvEscape(value) {
  if (value == null) return '';
  let s = String(value);
  if (typeof value === 'string' && /^[\s]*[=+@-]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// 从 plugin_meta.customInstructions 取文件名列表（逗号连接，供 CSV 导出）
function customInstructionsFiles(pluginMeta) {
  const ci = pluginMeta && pluginMeta.customInstructions;
  if (!Array.isArray(ci)) return '';
  return ci.map((i) => i && i.file).filter(Boolean).map((f) => String(f).trim()).join(',');
}

// 获取近期 API 调用错误记录
function buildErrorLogsFilter(query) {
  const userId = query.user_id;
  const userQ = (query.user_q || '').trim();
  const modelQ = (query.model_q || '').trim();
  const providerQ = (query.provider_q || '').trim();
  const statusCode = query.status_code;
  const errorType = (query.error_type || '').trim();
  const startDate = query.start_date;
  const endDate = query.end_date;
  const finalOnly = query.final_only === '1' || query.final_only === 'true';

  let where = 'WHERE 1=1';
  const params = [];
  let idx = 1;

  if (userId) { where += ` AND e.user_id = $${idx++}`; params.push(userId); }
  if (userQ) {
    where += ` AND (us.username ILIKE $${idx} OR CAST(e.user_id AS TEXT) ILIKE $${idx})`;
    params.push(`%${userQ}%`);
    idx++;
  }
  if (modelQ) {
    where += ` AND (m.name ILIKE $${idx} OR COALESCE(m.upstream_model_id,'') ILIKE $${idx} OR CAST(e.model_id AS TEXT) ILIKE $${idx} OR COALESCE(m.alias,'') ILIKE $${idx})`;
    params.push(`%${modelQ}%`);
    idx++;
  }
  if (providerQ) {
    where += ` AND (p.name ILIKE $${idx} OR CAST(e.provider_id AS TEXT) ILIKE $${idx})`;
    params.push(`%${providerQ}%`);
    idx++;
  }
  if (statusCode) { where += ` AND e.status_code = $${idx++}`; params.push(parseInt(statusCode, 10)); }
  if (errorType) {
    where += ` AND e.error_type ILIKE $${idx++}`;
    params.push(`%${errorType}%`);
  }
  if (startDate) { where += ` AND e.created_at >= $${idx++}::date`; params.push(startDate); }
  if (endDate) { where += ` AND e.created_at < ($${idx++}::date + INTERVAL '1 day')`; params.push(endDate); }
  if (finalOnly) { where += ` AND e.is_final = TRUE`; }

  const fromSql = `
      FROM api_error_records e
      LEFT JOIN users us ON e.user_id = us.id
      LEFT JOIN api_keys ak ON e.api_key_id = ak.id
      LEFT JOIN models m ON e.model_id = m.id
      LEFT JOIN providers p ON e.provider_id = p.id`;

  return { where, params, idx, fromSql };
}

router.get('/error-logs', requireAuth, requireAdmin, async (req, res) => {
  try {
    // 确保表存在（首次部署兼容）
    const { ensureApiErrorRecordsTable, RETENTION_DAYS } = require('../../utils/error-records');
    await ensureApiErrorRecordsTable();

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = (page - 1) * limit;
    const { where, params, idx: startIdx, fromSql } = buildErrorLogsFilter(req.query);
    let idx = startIdx;

    const countResult = await pool.query(
      `SELECT COUNT(*) ${fromSql} ${where}`, params
    );
    const total = parseInt(countResult.rows[0].count);

    const dataParams = [...params, limit, offset];
    const result = await pool.query(`
      SELECT
        e.id,
        e.user_id,
        e.api_key_id,
        e.model_id,
        e.provider_id,
        e.request_type,
        e.status_code,
        e.error_type,
        e.error_message,
        e.error_body,
        e.latency_ms,
        e.ip_address,
        e.is_final,
        e.created_at,
        us.username,
        ak.key_prefix,
        ak.name as key_name,
        m.series,
        m.name as model_name,
        m.upstream_model_id,
        p.name as provider_name
      ${fromSql}
      ${where}
      ORDER BY e.created_at DESC
      LIMIT $${idx++} OFFSET $${idx++}
    `, dataParams);

    res.json({
      total,
      page,
      limit,
      retention_days: RETENTION_DAYS,
      logs: result.rows
    });
  } catch (error) {
    Logger.error('[获取错误记录] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 导出调用记录（CSV，沿用当前筛选条件，最多 5 万条）
router.get('/usage-logs/export', requireAuth, requireAdmin, async (req, res) => {
  try {
    const maxRows = Math.min(parseInt(req.query.limit) || 50000, 50000);
    const { where, params, idx: startIdx, fromSql } = buildUsageLogsFilter(req.query);
    let idx = startIdx;

    const result = await pool.query(`
      SELECT
        u.created_at,
        us.username,
        u.user_id,
        COALESCE(
          m.name,
          CASE WHEN u.request_type = 'fusion' THEN 'Fusion' ELSE NULL END,
          u.model_id
        ) as model_name,
        m.upstream_model_id,
        u.requested_model,
        u.resolved_model,
        u.response_model,
        m.series,
        p.name as provider_name,
        ak.key_prefix,
        ak.name as key_name,
        u.request_type,
        COALESCE(u.request_source, 'unknown') as request_source,
        u.tokens_used,
        u.prompt_tokens,
        u.completion_tokens,
        u.cached_tokens,
        u.plugin_meta,
        u.cost,
        u.latency_ms,
        u.is_stream,
        u.ttft_ms,
        u.tpot_ms,
        u.output_tps,
        u.e2e_ms,
        u.upstream_processing_ms,
        u.service_tier,
        u.ip_address
      ${fromSql}
      ${where}
      ORDER BY u.created_at DESC
      LIMIT $${idx++}
    `, [...params, maxRows]);

    const { sourceLabel } = require('../../utils/request-source');
    const header = [
      '时间', '用户名', '用户ID', '模型', '上游模型ID', '系列', '供应商',
      'Key前缀', 'Key名称', '请求类型', '客户端', '总Token', '输入Token', '输出Token',
      '缓存Token', '积分', '延迟ms', '流式', 'TTFTms', 'TPOTms', '输出TPS', 'E2Ems', '上游处理ms', '服务层级',
      'IP', '自定义提示词文件', '客户端请求模型', '路由模型', '上游响应模型'
    ];

    const lines = [header.map(csvEscape).join(',')];
    for (const row of result.rows) {
      const created = formatShanghaiDateTime(row.created_at);
      lines.push([
        created,
        row.username || '',
        row.user_id,
        row.model_name || '',
        row.upstream_model_id || '',
        row.series || '',
        row.provider_name || '',
        row.key_prefix || '',
        row.key_name || '',
        row.request_type || '',
        sourceLabel(row.request_source),
        row.tokens_used || 0,
        row.prompt_tokens || 0,
        row.completion_tokens || 0,
        row.cached_tokens || 0,
        row.cost != null ? row.cost : '',
        row.latency_ms != null ? row.latency_ms : '',
        row.is_stream == null ? '' : (row.is_stream ? '是' : '否'),
        row.ttft_ms != null ? row.ttft_ms : '',
        row.tpot_ms != null ? row.tpot_ms : '',
        row.output_tps != null ? row.output_tps : '',
        row.e2e_ms != null ? row.e2e_ms : '',
        row.upstream_processing_ms != null ? row.upstream_processing_ms : '',
        row.service_tier || '',
        row.ip_address || '',
        customInstructionsFiles(row.plugin_meta),
        row.requested_model || '',
        row.resolved_model || '',
        row.response_model || ''
      ].map(csvEscape).join(','));
    }

    const stamp = formatShanghaiDateTime(new Date()).replace(/[: ]/g, '-');
    const bom = '\uFEFF';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="usage-logs-${stamp}.csv"`);
    res.send(bom + lines.join('\n'));
    Logger.info(`[用量导出] admin 导出 ${result.rows.length} 条`);
  } catch (error) {
    Logger.error('[导出用量日志] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单条调用记录详情（含 messages / response 大字段，须在 /export 之后注册以免被 :id 遮蔽）
router.get('/usage-logs/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: '无效的 ID' });

    const { where, params, fromSql } = buildUsageLogsFilter(req.query);
    const detailIdParam = params.length + 1;
    const result = await pool.query(`
      SELECT
        u.id,
        u.user_id,
        u.model_id,
        u.api_key_id,
        u.tokens_used,
        u.prompt_tokens,
        u.completion_tokens,
        u.cached_tokens,
        u.provider_id,
        u.request_type,
        COALESCE(u.request_source, 'unknown') as request_source,
        u.user_agent,
        u.latency_ms,
        u.is_stream,
        u.ttft_ms,
        u.upstream_first_byte_ms,
        u.generation_ms,
        u.tpot_ms,
        u.output_tps,
        u.e2e_ms,
        u.upstream_processing_ms,
        u.service_tier,
        u.rate_limit,
        u.ip_address,
        u.messages,
        u.response,
        u.plugin_meta,
        u.cost,
        u.created_at,
        us.username,
        ak.key_prefix,
        ak.name as key_name,
        m.series,
        COALESCE(
          m.name,
          CASE WHEN u.request_type = 'fusion' THEN 'Fusion' ELSE NULL END,
          u.model_id
        ) as model_name,
        m.upstream_model_id,
        u.requested_model,
        u.resolved_model,
        u.response_model,
        p.name as provider_name
      ${fromSql}
      ${where} AND u.id = $${detailIdParam}
    `, [...params, id]);

    if (!result.rows.length) return res.status(404).json({ error: '记录不存在' });
    const log = result.rows[0];
    // 读取消息中实际存在的上下文字段/区块；不使用客户端识别结果替代原文分析。
    res.json({ log: { ...log, message_analysis: analyzeMessages(log.messages) } });
  } catch (error) {
    Logger.error('[获取用量详情] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取供应商列表（支持可选分页：?page=&limit=&q=&status=&scope=&key_mode=&tag_id=）
router.get('/providers', requireAuth, requireProviderManager, async (req, res) => {
  try {
    await ensureKeyModeColumn();

    // 检查是否有 created_by 列
    const colCheck = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'created_by'"
    );
    const hasCreatedBy = colCheck.rows.length > 0;

    // 检查 notes 列（兼容旧库）
    let hasNotes = false;
    try {
      const notesCol = await pool.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'notes' LIMIT 1"
      );
      hasNotes = notesCol.rows.length > 0;
    } catch (_) { /* ignore */ }

    const selectSql = hasCreatedBy
      ? `SELECT p.*, u.username FROM providers p LEFT JOIN users u ON p.created_by = u.id`
      : `SELECT p.* FROM providers p`;
    const fromSql = hasCreatedBy
      ? `FROM providers p LEFT JOIN users u ON p.created_by = u.id`
      : `FROM providers p`;
    const orderSql = hasCreatedBy
      ? 'ORDER BY p.created_by NULLS FIRST, p.name'
      : 'ORDER BY p.name';

    const q = (req.query.q || '').trim();
    const status = (req.query.status || '').trim();
    const scope = (req.query.scope || '').trim();
    const keyMode = (req.query.key_mode || '').trim();
    const tagId = req.query.tag_id != null && req.query.tag_id !== ''
      ? parseInt(req.query.tag_id, 10)
      : null;

    const whereParts = [];
    const params = [];
    let idx = 1;

    if (q) {
      const fields = [`p.name ILIKE $${idx}`, `COALESCE(p.base_url,'') ILIKE $${idx}`];
      if (hasNotes) fields.push(`COALESCE(p.notes,'') ILIKE $${idx}`);
      if (hasCreatedBy) fields.push(`COALESCE(u.username,'') ILIKE $${idx}`);
      whereParts.push(`(${fields.join(' OR ')})`);
      params.push(`%${q}%`);
      idx++;
    }
    if (status === 'enabled') {
      whereParts.push('p.enabled = TRUE');
    } else if (status === 'disabled') {
      whereParts.push('p.enabled = FALSE');
    }
    if (hasCreatedBy) {
      if (scope === 'global') whereParts.push('p.created_by IS NULL');
      else if (scope === 'user') whereParts.push('p.created_by IS NOT NULL');
    }
    if (keyMode === 'script') {
      whereParts.push(`COALESCE(p.key_mode, 'fixed') = 'script'`);
    } else if (keyMode === 'fixed') {
      whereParts.push(`COALESCE(p.key_mode, 'fixed') <> 'script'`);
    }
    if (Number.isFinite(tagId) && tagId > 0) {
      whereParts.push(
        `EXISTS (SELECT 1 FROM provider_tag_assignments pta WHERE pta.provider_id = p.id AND pta.tag_id = $${idx})`
      );
      params.push(tagId);
      idx++;
    }

    const where = whereParts.length ? ` WHERE ${whereParts.join(' AND ')}` : '';

    // 批量查询供应商标签
    const loadTags = async (providerIds) => {
      const tagMap = {};
      if (!providerIds.length) return tagMap;
      try {
        const tagsResult = await pool.query(`
          SELECT pta.provider_id, pt.id, pt.name, pt.color
          FROM provider_tag_assignments pta
          JOIN provider_tags pt ON pta.tag_id = pt.id
          WHERE pta.provider_id = ANY($1)
        `, [providerIds]);
        for (const row of tagsResult.rows) {
          if (!tagMap[row.provider_id]) tagMap[row.provider_id] = [];
          tagMap[row.provider_id].push({ id: row.id, name: row.name, color: row.color });
        }
      } catch (_) { /* 供应商标签表可能尚未创建 */ }
      return tagMap;
    };

    // 列表脱敏：不返回完整 api_key / api_keys，仅标记是否已配置与数量
    const maskProvider = (r, tagMap) => {
      const { api_key, api_keys, ark_secret_key, cpa_management_key, ...rest } = r;
      const keyCount = countProviderApiKeys(r);
      return {
        ...rest,
        has_api_key: keyCount > 0,
        api_key_count: keyCount,
        has_ark_secret_key: !!ark_secret_key,
        has_cpa_management_key: !!cpa_management_key,
        api_key_select_mode: getApiKeySelectMode(r),
        endpoints: normalizeProviderEndpoints(r).filter(e => !e.primary).map(({ index, primary, ...entry }) => ({ url: entry.url, format: entry.format, enabled: entry.enabled, label: entry.label })),
        endpoint_count: countProviderEndpoints(r),
        tags: tagMap[r.id] || []
      };
    };

    // 全库统计（不受列表筛选影响，供顶部卡片）
    const loadStats = async () => {
      try {
        if (hasCreatedBy) {
          const r = await pool.query(`
            SELECT
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE created_by IS NULL)::int AS global_count,
              COUNT(*) FILTER (WHERE created_by IS NOT NULL)::int AS user_count,
              COUNT(*) FILTER (WHERE enabled)::int AS enabled_count,
              COUNT(*) FILTER (WHERE COALESCE(key_mode, 'fixed') = 'script')::int AS script_count
            FROM providers
          `);
          const s = r.rows[0] || {};
          return {
            total: s.total || 0,
            globalCount: s.global_count || 0,
            userCount: s.user_count || 0,
            enabledCount: s.enabled_count || 0,
            scriptCount: s.script_count || 0
          };
        }
        const r = await pool.query(`
          SELECT
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE enabled)::int AS enabled_count,
            COUNT(*) FILTER (WHERE COALESCE(key_mode, 'fixed') = 'script')::int AS script_count
          FROM providers
        `);
        const s = r.rows[0] || {};
        return {
          total: s.total || 0,
          globalCount: s.total || 0,
          userCount: 0,
          enabledCount: s.enabled_count || 0,
          scriptCount: s.script_count || 0
        };
      } catch (err) {
        Logger.warn(`[供应商列表] 统计失败: ${err.message}`);
        return { total: 0, globalCount: 0, userCount: 0, enabledCount: 0, scriptCount: 0 };
      }
    };

    // 无 page 参数时保持旧行为（全量数组），兼容导出/脚本等场景
    if (req.query.page === undefined) {
      const result = await pool.query(`${selectSql} ${where} ${orderSql}`, params);
      const tagMap = await loadTags(result.rows.map(r => r.id));
      return res.json(result.rows.map(r => maskProvider(r, tagMap)));
    }

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
    const offset = (page - 1) * limit;

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS count ${fromSql} ${where}`,
      params
    );
    const total = countResult.rows[0].count;
    const stats = await loadStats();

    const listParams = [...params, limit, offset];
    const limIdx = params.length + 1;
    const offIdx = params.length + 2;
    const result = await pool.query(
      `${selectSql} ${where} ${orderSql} LIMIT $${limIdx} OFFSET $${offIdx}`,
      listParams
    );
    const tagMap = await loadTags(result.rows.map(r => r.id));
    res.json({
      items: result.rows.map(r => maskProvider(r, tagMap)),
      total,
      page,
      limit,
      stats
    });
  } catch (error) {
    Logger.error('[获取供应商列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
