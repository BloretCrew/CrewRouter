'use strict';

const { pool } = require('../models/database');
const { logRetention } = require('./retention-log');
const { getRetentionConfig, isHealthy } = require('./usage-agg');

const DEFAULTS = {
  batchSize: 500,
  batchIntervalMs: 2000,
};
const GB = 1024 * 1024 * 1024;

async function tableSizeBytes() {
  const result = await pool.query(`SELECT pg_total_relation_size('usage_records') AS bytes`);
  return Number((result.rows[0] && result.rows[0].bytes) || 0);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const PURGE_SESSION = "NULLIF(u.plugin_meta->'attribution'->>'sessionId', '')";
const PURGE_ORDER = 'ORDER BY u.created_at ASC, u.id ASC';

function purgeEligibility(sizeTriggered) {
  return `(${sizeTriggered ? 'TRUE' : 'FALSE'} OR u.created_at < $1::timestamptz)
    AND (${PURGE_SESSION} IS NULL OR u.plugin_meta->'attribution'->>'archived' = 'true')`;
}

async function getPurgeCandidateStats(cutoff, sizeTriggered, maxTotal) {
  const capped = maxTotal < Number.MAX_SAFE_INTEGER;
  const result = await pool.query(
    `WITH candidates AS MATERIALIZED (
       SELECT u.id, ${PURGE_SESSION} AS session_id
       FROM usage_records u WHERE ${purgeEligibility(sizeTriggered)}
       ${capped ? `${PURGE_ORDER} LIMIT $2` : ''}
     )
     SELECT COUNT(*) AS records, COUNT(DISTINCT session_id) AS sessions,
       (SELECT COUNT(*) FROM usage_message_analysis analysis JOIN candidates ON candidates.id = analysis.usage_id) AS analysis_records
     FROM candidates`,
    capped ? [cutoff, maxTotal] : [cutoff]
  );
  const row = result.rows[0] || {};
  return {
    records: Number(row.records) || 0,
    sessions: Number(row.sessions) || 0,
    analysisRecords: Number(row.analysis_records) || 0,
  };
}

function estimatePurgeDryRun(stats, batchSize, sizeTriggered, purgeSizeGb, maxTotal) {
  const candidateCount = stats.records;
  const batches = candidateCount ? Math.ceil(candidateCount / batchSize) : 0;
  return {
    candidateCount,
    candidateSessions: stats.sessions,
    estimatedDeletionResult: {
      records: candidateCount,
      batches,
      analysisRecords: stats.analysisRecords,
      stopReason: !candidateCount ? 'no-candidates' : candidateCount >= maxTotal ? 'record-limit' : 'candidates-exhausted',
      sizeTriggered,
      sizeThresholdGb: purgeSizeGb,
    },
  };
}

async function deleteBatch(cutoff, batchSize, sizeTriggered = false) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const candidates = await client.query(
      `SELECT id
       FROM usage_records u
       WHERE ${purgeEligibility(sizeTriggered)}
       ${PURGE_ORDER}
       LIMIT $2
       FOR UPDATE OF u`,
      [cutoff, batchSize]
    );
    const ids = candidates.rows.map((row) => row.id);
    if (ids.length === 0) {
      await client.query('COMMIT');
      return { deleted: 0, analysisDeleted: 0 };
    }

    await require('./provider-usage-history').archiveProviderUsage(client, { ids });
    const { rows: [counts] } = await client.query(
      `WITH removed_analysis AS (
         DELETE FROM usage_message_analysis WHERE usage_id = ANY($1::int[]) RETURNING 1
       ), analysis_count AS (
         SELECT COUNT(*)::int AS total FROM removed_analysis
       ), removed_usage AS (
         DELETE FROM usage_records
         WHERE id = ANY($1::int[]) AND (SELECT total FROM analysis_count) >= 0
         RETURNING 1
       )
       SELECT (SELECT COUNT(*)::int FROM removed_usage) AS deleted,
              (SELECT total FROM analysis_count) AS "analysisDeleted"`,
      [ids]
    );
    await client.query('COMMIT');
    return counts;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // 保留原始删除错误，避免掩盖根因。
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 执行一次明细清除。
 * 只清除窗口外的已压缩记录，以及窗口外没有 sessionId 的无主记录；
 * 未压缩且带 sessionId 的记录留给后续压缩任务。
 *
 * opts: { purgeDays, dryRun, batchSize, batchIntervalMs }
 */
async function runPurgeOnce(opts = {}) {
  const cfg = await getRetentionConfig({ fresh: true });
  const purgeDays = opts.purgeDays === undefined ? cfg.purgeDays : Number(opts.purgeDays);
  const purgeSizeGb = opts.purgeSizeGb === undefined ? cfg.purgeSizeGb : Number(opts.purgeSizeGb);
  const dryRun = Boolean(opts.dryRun);
  const batchSize = normalizePositiveInt(opts.batchSize, DEFAULTS.batchSize);
  const batchIntervalMs = opts.batchIntervalMs === undefined
    ? DEFAULTS.batchIntervalMs
    : Math.max(0, Number(opts.batchIntervalMs) || 0);

  if (!Number.isInteger(purgeDays) || purgeDays < 0 || purgeDays > 3650) {
    const error = new Error('purge_days must be a non-negative integer within range');
    error.code = 'RETENTION_INVALID_VALUE';
    throw error;
  }
  if (!Number.isInteger(purgeSizeGb) || purgeSizeGb < 0 || purgeSizeGb > 1024) {
    const error = new Error('purge_size_gb must be a non-negative integer within range');
    error.code = 'RETENTION_INVALID_VALUE';
    throw error;
  }
  if (purgeDays === 0 && purgeSizeGb === 0) {
    logRetention('[清除] 跳过：时长和大小阈值均为 0');
    return { deleted: 0, analysisDeleted: 0, sessions: 0, aborted: false, dryRun, skipped: 'disabled' };
  }
  const sizeTriggered = purgeSizeGb > 0 && (await tableSizeBytes()) > purgeSizeGb * GB;
  const ageEnabled = purgeDays > 0;
  const cutoff = ageEnabled ? new Date(Date.now() - purgeDays * 86400000).toISOString() : null;
  if (!sizeTriggered && !ageEnabled) {
    logRetention(`[清除] 跳过：表大小未超过 ${purgeSizeGb} GB 且时长阈值已禁用`);
    return { deleted: 0, analysisDeleted: 0, sessions: 0, aborted: false, dryRun, skipped: 'size-under-threshold' };
  }
  const maxTotal = normalizePositiveInt(opts.maxTotalRecords, Number.MAX_SAFE_INTEGER);
  logRetention(`[清除] 开始${dryRun ? '（dry-run）' : ''}：窗口=${purgeDays}天，边界=${cutoff}`);

  if (dryRun) {
    const stats = await getPurgeCandidateStats(cutoff, sizeTriggered, maxTotal);
    logRetention(`[清除][dry-run] 边界 ${cutoff}，预计删除 ${stats.records} 行，受影响 session ${stats.sessions} 个`);
    const estimate = estimatePurgeDryRun(stats, batchSize, sizeTriggered, purgeSizeGb, maxTotal);
    return {
      deleted: estimate.estimatedDeletionResult.records,
      analysisDeleted: estimate.estimatedDeletionResult.analysisRecords,
      sessions: estimate.candidateSessions,
      ...estimate,
      aborted: false,
      dryRun: true,
      cutoff,
    };
  }

  let deleted = 0;
  let analysisDeleted = 0;
  let batches = 0;
  let consecutiveFailures = 0;
  let aborted = false;

  while (deleted < maxTotal) {
    if (!(await isHealthy())) {
      consecutiveFailures += 1;
      logRetention(`[清除] 健康检查失败（${consecutiveFailures}/2）`);
      if (consecutiveFailures >= 2) {
        aborted = true;
        logRetention('[清除] 中止：连续两次健康检查失败');
        break;
      }
      continue;
    }
    consecutiveFailures = 0;

    const currentBatchSize = Math.min(batchSize, maxTotal - deleted);
    const result = await deleteBatch(cutoff, currentBatchSize, sizeTriggered);
    if (result.deleted === 0) break;
    deleted += result.deleted;
    analysisDeleted += result.analysisDeleted;
    batches += 1;
    logRetention(`[清除] 批次 ${batches}：删除 usage_records ${result.deleted} 行，analysis ${result.analysisDeleted} 行，累计 ${deleted} 行`);

    if (deleted >= maxTotal || result.deleted < currentBatchSize) break;
    if (sizeTriggered && (await tableSizeBytes()) <= purgeSizeGb * GB) break;
    await sleep(batchIntervalMs);
  }

  if (!aborted) {
    try {
      await pool.query('VACUUM ANALYZE usage_records');
      logRetention('[清除] VACUUM ANALYZE 完成（未执行 VACUUM FULL）');
    } catch (err) {
      logRetention(`[清除] VACUUM ANALYZE 失败：${err.message}`);
    }
  }

  logRetention(`[清除] ${aborted ? '中止' : '完成'}：删除 ${deleted} 行，analysis ${analysisDeleted} 行，批次 ${batches}`);
  return { deleted, analysisDeleted, sessions: 0, aborted, dryRun: false, cutoff, batches };
}

// 兼容早期草稿调用方；新的触发入口统一使用 runPurgeOnce。
const purgeOnce = runPurgeOnce;

module.exports = { runPurgeOnce, purgeOnce, deleteBatch };
