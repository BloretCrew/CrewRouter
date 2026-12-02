'use strict';

const { pool } = require('../models/database');
const Logger = require('../logger');
const { analyzeMessages, createMessageStatsAggregator } = require('./message-analysis');

let workerTimer = null;
let workerRunPromise = null;
let scanRunning = false;
let messageAnalysisSchemaReady = false;
const MAX_WORKER_SWEEP_BATCHES = 60;
const REPORT_BATCH_SIZE = 500;

const ANALYZABLE_USAGE = `ur.messages IS NOT NULL
  AND ur.created_at >= TIMESTAMP '2000-01-01'
  AND ur.created_at <= (statement_timestamp() AT TIME ZONE 'Asia/Shanghai') + INTERVAL '5 minutes'
  AND COALESCE(ur.tokens_used, 0) >= 0
  AND (ur.cost IS NULL OR (ur.cost >= 0 AND ur.cost::text NOT IN ('NaN', 'Infinity', '-Infinity')))`;

async function ensureWorkspacePathIndex() {
  const index = await pool.query(`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = current_schema() AND indexname = 'idx_uma_workspace'
  `);
  const definition = index.rows[0]?.indexdef || '';
  if (definition && !/md5\s*\(\s*workspace_path\s*\)/i.test(definition)) {
    await pool.query('DROP INDEX IF EXISTS idx_uma_workspace');
  }
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_uma_workspace ON usage_message_analysis (md5(workspace_path)) WHERE workspace_path IS NOT NULL`);
}

async function ensureMessageAnalysisTable() {
  if (messageAnalysisSchemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usage_message_analysis (
      id SERIAL PRIMARY KEY,
      usage_id INTEGER NOT NULL REFERENCES usage_records(id) ON DELETE CASCADE UNIQUE,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMP NOT NULL,
      analyzed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      request_source VARCHAR(32) NOT NULL DEFAULT 'unknown',
      workspace_path TEXT,
      message_count INTEGER NOT NULL DEFAULT 0,
      total_characters INTEGER NOT NULL DEFAULT 0,
      total_lines INTEGER NOT NULL DEFAULT 0,
      metadata_message_count INTEGER NOT NULL DEFAULT 0,
      has_workspace_path BOOLEAN NOT NULL DEFAULT FALSE,
      has_git_status BOOLEAN NOT NULL DEFAULT FALSE,
      has_project_layout BOOLEAN NOT NULL DEFAULT FALSE,
      has_environment_context BOOLEAN NOT NULL DEFAULT FALSE,
      block_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
      observed_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
      "values" JSONB NOT NULL DEFAULT '{}'::jsonb,
      tokens_used BIGINT NOT NULL DEFAULT 0,
      cost DECIMAL(20, 8) NOT NULL DEFAULT 0
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_uma_created ON usage_message_analysis(created_at)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_uma_user_created ON usage_message_analysis(user_id, created_at)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_uma_source_created ON usage_message_analysis(request_source, created_at)');
  await ensureWorkspacePathIndex();
  messageAnalysisSchemaReady = true;
}

function analyzePendingRow(row) {
  const analysis = analyzeMessages(row.messages, { includeMessages: false });
  const { values } = analysis;
  return {
    usage_id: row.id,
    workspace_path: values.workspace_path,
    message_count: analysis.message_count,
    total_characters: analysis.total_characters,
    total_lines: analysis.total_lines,
    metadata_message_count: analysis.metadata_message_indexes.length,
    has_workspace_path: Boolean(values.workspace_path),
    has_git_status: Boolean(values.git_status),
    has_project_layout: Boolean(values.project_layout),
    has_environment_context: Boolean(values.environment_context),
    block_counts: analysis.block_counts,
    observed_fields: analysis.observed_fields,
    details: values,
  };
}

async function persistAnalysisBatch(analyses) {
  if (!analyses.length) return 0;
  const { rowCount } = await pool.query(`WITH available AS MATERIALIZED (
      SELECT ur.id, ur.user_id, ur.created_at, ur.request_source, ur.tokens_used, ur.cost, analysis.*
      FROM jsonb_to_recordset($1::jsonb) AS analysis (
        usage_id integer, workspace_path text, message_count integer, total_characters integer,
        total_lines integer, metadata_message_count integer, has_workspace_path boolean,
        has_git_status boolean, has_project_layout boolean, has_environment_context boolean,
        block_counts jsonb, observed_fields jsonb, details jsonb
      ) JOIN usage_records ur ON ur.id = analysis.usage_id
      WHERE ${ANALYZABLE_USAGE}
      ORDER BY ur.id FOR KEY SHARE OF ur
    ) INSERT INTO usage_message_analysis (
      usage_id, user_id, created_at, request_source, workspace_path,
      message_count, total_characters, total_lines, metadata_message_count,
      has_workspace_path, has_git_status, has_project_layout, has_environment_context,
      block_counts, observed_fields, "values", tokens_used, cost
    ) SELECT usage_id, user_id, created_at, LOWER(COALESCE(NULLIF(request_source, ''), 'unknown')), workspace_path,
      message_count, total_characters, total_lines, metadata_message_count,
      has_workspace_path, has_git_status, has_project_layout, has_environment_context,
      block_counts, observed_fields, details, COALESCE(tokens_used, 0), COALESCE(cost, 0)
    FROM available ORDER BY usage_id ON CONFLICT (usage_id) DO NOTHING`, [JSON.stringify(analyses)]);
  return rowCount;
}

async function scanPendingMessageAnalysis(options = {}) {
  if (scanRunning) return { scanned: 0, skipped: true };
  scanRunning = true;
  const batchSize = Math.min(Math.max(Math.trunc(Number(options.batchSize)) || 50, 1), 500);
  const { afterId } = options;
  const params = afterId == null ? [batchSize] : [batchSize, afterId];
  const cursorFilter = afterId == null ? '' : 'AND ur.id > $2';
  try {
    await ensureMessageAnalysisTable();
    // 不在长事务里持有 usage_records 行锁：analyzeMessages 可能很慢，
    // 旧实现 BEGIN + FOR UPDATE 跨分析会导致 idle in transaction，堵住启动期 ALTER TABLE。
    // 并发重复分析由 ON CONFLICT (usage_id) DO NOTHING 消化。
    const pending = await pool.query(
      `SELECT ur.id, ur.messages
       FROM usage_records ur
       LEFT JOIN usage_message_analysis uma ON uma.usage_id = ur.id
       WHERE uma.usage_id IS NULL AND ${ANALYZABLE_USAGE} ${cursorFilter}
       ORDER BY ur.id ASC
       LIMIT $1`,
      params
    );

    const persisted = await persistAnalysisBatch(pending.rows.map(analyzePendingRow));
    if (persisted) Logger.info(`[消息分析] 已持久化 ${persisted} 条请求的结构化标记`);
    return { scanned: persisted, skipped: false, lastId: pending.rows.at(-1)?.id ?? null };
  } catch (error) {
    Logger.warn(`[消息分析] 后台扫描失败: ${error.message}`);
    return { scanned: 0, error: error.message };
  } finally {
    scanRunning = false;
  }
}

async function backfillMessageAnalysis(batchSize) {
  let total = 0;
  let afterId = null;
  do {
    const result = await scanPendingMessageAnalysis({ batchSize, afterId });
    if (result.error) throw new Error(result.error);
    if (result.skipped) throw new Error('已有消息分析扫描正在运行');
    total += result.scanned;
    afterId = result.lastId;
  } while (afterId !== null);
  return total;
}

function startMessageAnalysisWorker(options = {}) {
  if (workerTimer) return;
  const intervalMs = Math.max(Number(options.intervalMs) || 5000, 1000);
  let afterId = null;
  let sweepBatches = 0;
  const run = () => {
    if (workerRunPromise) return workerRunPromise;
    workerRunPromise = scanPendingMessageAnalysis({ batchSize: options.batchSize, afterId })
      .then(result => {
        if (result.error || result.skipped) return;
        sweepBatches += 1;
        afterId = result.lastId;
        if (afterId === null || sweepBatches >= MAX_WORKER_SWEEP_BATCHES) {
          afterId = null;
          sweepBatches = 0;
        }
      })
      .catch(() => {})
      .finally(() => { workerRunPromise = null; });
    return workerRunPromise;
  };
  void run();
  workerTimer = setInterval(run, intervalMs);
  workerTimer.unref?.();
  Logger.info(`[消息分析] 后台扫描器已启动（每 ${intervalMs}ms 扫描一次）`);
}

async function stopMessageAnalysisWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
  if (workerRunPromise) await workerRunPromise;
}

async function getMessageAnalysisStatus(userId = null, db = pool) {
  const params = userId == null ? [] : [userId];
  const usageScope = userId == null ? '' : 'AND ur.user_id = $1';
  const analysisScope = userId == null ? '' : 'WHERE user_id = $1';
  const result = await db.query(`
    SELECT usage.total_requests, usage.pending_requests, analysis.analyzed_requests, analysis.last_scanned_at
    FROM (
      SELECT COUNT(*)::int AS total_requests,
             (COUNT(*) FILTER (WHERE uma.usage_id IS NULL))::int AS pending_requests
      FROM usage_records ur
      LEFT JOIN usage_message_analysis uma ON uma.usage_id = ur.id
      WHERE ur.messages IS NOT NULL ${usageScope}
    ) usage
    CROSS JOIN (
      SELECT COUNT(*)::int AS analyzed_requests, MAX(analyzed_at) AS last_scanned_at
      FROM usage_message_analysis ${analysisScope}
    ) analysis
  `, params);
  const row = result.rows[0] || {};
  return {
    total_requests: Number(row.total_requests || 0),
    analyzed_requests: Number(row.analyzed_requests || 0),
    pending_requests: Number(row.pending_requests || 0),
    last_scanned_at: row.last_scanned_at || null,
  };
}

async function readMessageAnalysisStats(query, userId = null) {
  const params = [];
  const filters = [];
  const bind = value => `$${params.push(value)}`;
  if (userId != null) filters.push(`user_id = ${bind(userId)}`);
  if (query.start && query.end) {
    filters.push(`created_at >= ${bind(query.start)}::date AND created_at < (${bind(query.end)}::date + INTERVAL '1 day')`);
  } else {
    const days = Math.min(Math.max(parseInt(query.days, 10) || 30, 1), 365);
    filters.push(`created_at >= NOW() - (${bind(days)}::int * INTERVAL '1 day')`);
  }
  const source = String(query.request_source || '').trim().toLowerCase();
  if (source) filters.push(`request_source = ${bind(source)}`);
  if (query.workspace_path) {
    const workspace = bind(String(query.workspace_path));
    filters.push(`md5(workspace_path) = md5(${workspace}::text) AND workspace_path = ${workspace}`);
  }
  const block = String(query.block || '').replace(/[^a-z0-9_-]/gi, '');
  if (block) filters.push(`COALESCE((block_counts ->> ${bind(block)})::int, 0) > 0`);

  const sql = `SELECT created_at, request_source, message_count, total_characters,
    total_lines, metadata_message_count, block_counts, tokens_used, cost,
    COALESCE(NULLIF(workspace_path, ''), "values"->>'workspace_path') AS workspace_path,
    COALESCE("values"->'git_status' NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb), FALSE) AS git_present
    FROM usage_message_analysis WHERE ${filters.join(' AND ')} ORDER BY created_at ASC`;
  const aggregator = createMessageStatsAggregator({ stored: true });
  const client = await pool.connect();
  let releaseError;
  let status;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`DECLARE message_report NO SCROLL CURSOR FOR ${sql}`, params);
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${REPORT_BATCH_SIZE} FROM message_report`);
      for (const row of rows) aggregator.add(row);
      if (rows.length < REPORT_BATCH_SIZE) break;
    }
    status = await getMessageAnalysisStatus(userId, client);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { releaseError = rollbackError; }
    throw error;
  } finally {
    client.release(releaseError);
  }
  const stats = aggregator.finish();
  stats.summary.analysis_status = status;
  return stats;
}

module.exports = { scanPendingMessageAnalysis, backfillMessageAnalysis, startMessageAnalysisWorker, stopMessageAnalysisWorker, getMessageAnalysisStatus, readMessageAnalysisStats, ensureMessageAnalysisTable };
