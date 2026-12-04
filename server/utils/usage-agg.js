/**
 * 统计聚合表（任务书 Phase 1）：usage_daily_agg
 *
 * 作用：把 usage_records 按（天、用户、模型、密钥、客户端）聚合并永久保留，
 * 作为用户用量总览的「窗口外真相源」，保证明细
 * 被清除（Phase 3）后统计/排行/长窗口计数仍连续。
 *
 * 设计约定：
 * - 键列写入归一化值：NULL → user_id=0 / model_id='' / api_key_id=0 /
 *   request_source='unknown'，使普通 UNIQUE 约束与 ON CONFLICT 可直接使用。
 * - 按用户和自然日重算明细快照。开始清理后保留原有快照，清理归档独立累加。
 * - 聚合数据永不删除（任务书追加约束）。
 * - 任务书列清单之外额外加了 prompt_tokens / completion_tokens 两列：
 *   统计页「输入/输出」卡片需要窗口外这部分数据，否则双轨合并后会断档。
 */

const http = require('http');
const { pool } = require('../models/database');
const config = require('../config-loader');
const Logger = require('../logger');
const { logRetention } = require('./retention-log');
const { shanghaiDateString } = require('./timezone');
const { DEFAULT_DETAIL_WINDOW_DAYS, DEFAULT_COMPRESS_DAYS, getRetentionConfig, invalidateRetentionConfigCache } = require('./retention-config');
const { archiveProviderUsage } = require('./provider-usage-history');
const { lockUsageHistory } = require('./purged-usage-history');
const { withTransaction } = require('./postgres-transaction');
const { DAILY_USAGE_KEYS, DAILY_USAGE_GROUP, DAILY_USAGE_METRICS } = require('./usage-daily-metrics');
const { normalizedUsageSourceSql } = require('./usage-request-source-sql');
const { createDailyTaskScheduler } = require('./daily-task-scheduler');

const AGG_TABLE = 'usage_daily_agg';
const AGG_COVERAGE_TTL_MS = 30000;
const HEALTH_PORT = (config.app && config.app.port) || 20003;
const AGG_METRICS = Object.keys(DAILY_USAGE_METRICS);
const SNAPSHOT_ELIGIBILITY = `NOT EXISTS (
  SELECT 1 FROM usage_purged_daily_agg purged
  WHERE purged.user_id = COALESCE(usage_records.user_id, 0)
    AND purged.agg_date = usage_records.created_at::date
)`;
const missingSnapshotMembership = usageId => `NOT EXISTS (
  SELECT 1 FROM usage_daily_snapshot_records membership WHERE membership.usage_id = ${usageId}
)`;

let aggTableReady = false;
let aggTableRetryAt = 0;
let aggTableProbe;

// ---------- 表 ----------

/**
 * 建表（IF NOT EXISTS）。新表加普通索引即可（无并发写者，仅每日 03:05 单写者）；
 * 任务书「索引一律 CONCURRENTLY」针对的是 usage_records 等热表，这里不涉及。
 */
async function ensureUsageDailyAggTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${AGG_TABLE} (
      id BIGSERIAL PRIMARY KEY,
      agg_date DATE NOT NULL,
      user_id INTEGER NOT NULL DEFAULT 0,
      model_id VARCHAR(100) NOT NULL DEFAULT '',
      api_key_id INTEGER NOT NULL DEFAULT 0,
      request_source VARCHAR(32) NOT NULL DEFAULT 'unknown',
      request_count BIGINT NOT NULL DEFAULT 0,
      tokens_used BIGINT NOT NULL DEFAULT 0,
      cached_tokens BIGINT NOT NULL DEFAULT 0,
      weighted_tokens BIGINT NOT NULL DEFAULT 0,
      cost NUMERIC NOT NULL DEFAULT 0,
      latency_sum BIGINT NOT NULL DEFAULT 0,
      latency_count INTEGER NOT NULL DEFAULT 0,
      prompt_tokens BIGINT NOT NULL DEFAULT 0,
      completion_tokens BIGINT NOT NULL DEFAULT 0,
      tracks_requests BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE (${DAILY_USAGE_KEYS})
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_daily_agg_date ON ${AGG_TABLE} (agg_date)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_daily_agg_user_date ON ${AGG_TABLE} (user_id, agg_date)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_daily_agg_date_source ON ${AGG_TABLE} (agg_date, request_source)`);
  aggTableReady = true;
  invalidateAggCoverageCache();
  Logger.info('[每日聚合] 表 usage_daily_agg 已就绪');
}

async function probeAggTable() {
  try {
    const { rows: [row] } = await pool.query('SELECT to_regclass($1) AS t', [AGG_TABLE]);
    if (row?.t) aggTableReady = true;
  } catch {
    return aggTableReady;
  }
  return aggTableReady;
}

async function isAggTableReady() {
  if (aggTableReady || Date.now() < aggTableRetryAt) return aggTableReady;
  aggTableProbe ??= probeAggTable().finally(() => {
    aggTableRetryAt = Date.now() + AGG_COVERAGE_TTL_MS;
    aggTableProbe = null;
  });
  return aggTableProbe;
}

async function prepareDailyAggTable() {
  if (!(await isAggTableReady())) await ensureUsageDailyAggTable();
}

// ---------- 日期工具 ----------

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 从 startDate 到 endDate（含）按自然月切块 */
function monthChunks(startDate, endDate) {
  const chunks = [];
  let cursor = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  while (cursor <= end) {
    const next = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    const last = next > end ? end : new Date(next.getTime() - 86400000);
    chunks.push({ start: cursor.toISOString().slice(0, 10), end: last.toISOString().slice(0, 10) });
    cursor = next;
  }
  return chunks;
}

/**
 * 把一个 [startDate, endDate]（含）查询区间按明细保留窗口切成两段：
 * - detail：窗口内（最近 detailWindowDays 个整日历日）→ 走 usage_records 明细
 * - agg：窗口外 → 走 usage_daily_agg 聚合表
 * 返回 { detail: {start,end}|null, agg: {start,end}|null }。
 */
function computeSplit(startDate, endDate, detailWindowDays) {
  if (!detailWindowDays || detailWindowDays <= 0 || detailWindowDays >= 99999) {
    return { detail: { start: startDate, end: endDate }, agg: null };
  }
  const cutoff = addDays(shanghaiDateString(), -(detailWindowDays - 1)); // 明细窗口首日
  if (startDate >= cutoff) {
    return { detail: { start: startDate, end: endDate }, agg: null };
  }
  const aggEnd = addDays(cutoff, -1);
  if (endDate < cutoff) {
    return { detail: null, agg: { start: startDate, end: endDate } };
  }
  return { detail: { start: cutoff, end: endDate }, agg: { start: startDate, end: aggEnd } };
}

// ---------- 双轨分流计划 ----------

/** 聚合表覆盖范围缓存（30s TTL，回填/每日聚合运行时更新） */
let aggCoverageCache = {};

const maxStr = (a, b) => (a > b ? a : b);
const minStr = (a, b) => (a < b ? a : b);

/** 回填/每日聚合写入后调用，让统计端立即看到新覆盖范围 */
function invalidateAggCoverageCache() {
  aggCoverageCache = {};
}

async function loadAggCoverage() {
  try {
    const { rows: [bounds] } = await pool.query(`SELECT to_char(MIN(agg_date), 'YYYY-MM-DD') AS min_d,
      to_char(MAX(agg_date), 'YYYY-MM-DD') AS max_d FROM ${AGG_TABLE}`);
    return { min: bounds?.min_d ?? null, max: bounds?.max_d ?? null };
  } catch (err) {
    Logger.warn(`[每日聚合] 读取聚合表覆盖范围失败: ${err.message}`);
    return { min: null, max: null };
  }
}

async function readAggCoverage() {
  const cache = aggCoverageCache;
  if (cache.value && Date.now() - cache.loadedAt < AGG_COVERAGE_TTL_MS) return cache.value;
  cache.pending ??= loadAggCoverage().then(value => {
    cache.value = value;
    cache.loadedAt = Date.now();
    cache.pending = null;
    return value;
  });
  const value = await cache.pending;
  if (cache !== aggCoverageCache) {
    return readAggCoverage();
  }
  return value;
}

/**
 * 计算 [startDate, endDate]（上海日历日，含）的双轨查询计划。
 * detailRanges 和 agg 互不重叠，合起来覆盖整个请求区间。
 */
async function computeDualPlan(startDate, endDate) {
  const cfg = await getRetentionConfig();
  const aggReady = await isAggTableReady();
  const full = { detailRanges: [{ start: startDate, end: endDate }], agg: null, detailWindowDays: cfg.purgeDays, aggAvailable: aggReady, aggPartial: false };
  if (!cfg.aggEnabled || !aggReady || !cfg.purgeDays) return full;
  const split = computeSplit(startDate, endDate, cfg.purgeDays);
  if (!split.agg) return full;

  const cov = await readAggCoverage();
  if (!cov.min) return { ...full, aggAvailable: true }; // 表存在但为空（历史未回填）：全部走明细

  // 聚合段 = 外层窗口 ∩ 聚合表实际覆盖范围（与明细段必然不相交）
  const aggStart = maxStr(split.agg.start, cov.min);
  const aggEnd = minStr(split.agg.end, cov.max);
  if (aggStart > aggEnd) return { ...full, aggAvailable: true, aggPartial: true };

  const detailRanges = [];
  if (startDate < aggStart) detailRanges.push({ start: startDate, end: addDays(aggStart, -1) });
  if (aggEnd < endDate) detailRanges.push({ start: addDays(aggEnd, 1), end: endDate });
  return {
    ...full,
    detailRanges,
    agg: { start: aggStart, end: aggEnd },
    aggPartial: aggStart > split.agg.start || aggEnd < split.agg.end,
  };
}

// ---------- 健康检查（批间守护） ----------

function isHealthy() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: HEALTH_PORT, path: '/api/version', timeout: 3000 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function confirmAggBatchHealth() {
  if (await isHealthy()) return true;
  await sleep(800);
  return isHealthy();
}

// ---------- 聚合 upsert ----------

/**
 * 聚合 [startDate, endDate]（含，整日历日）中尚未开始清理的用户日用量。
 * 替换语义保证幂等。返回 { rows, startDate, endDate }（rows 仅计实际新增或变更的行）。
 */
async function aggregateDateRange(startDate, endDate) {
  const result = await withTransaction(pool, async client => {
    await lockUsageHistory(client);
    await archiveProviderUsage(client, { start: startDate, end: endDate });
    const result = await client.query(
      `WITH snapshot_records AS MATERIALIZED (
       SELECT id, created_at, user_id, model_id, api_key_id, request_source, tokens_used,
         cached_tokens, weighted_tokens, cost, latency_ms, prompt_tokens, completion_tokens
       FROM usage_records
       WHERE created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')
         AND ${SNAPSHOT_ELIGIBILITY}
     ), recorded_membership AS (
       INSERT INTO usage_daily_snapshot_records (usage_id)
       SELECT id FROM snapshot_records
       WHERE ${missingSnapshotMembership('snapshot_records.id')}
       ORDER BY id
       ON CONFLICT (usage_id) DO NOTHING
     )
     INSERT INTO ${AGG_TABLE} AS existing (${DAILY_USAGE_KEYS}, ${AGG_METRICS.join(', ')}, tracks_requests)
     SELECT ${DAILY_USAGE_GROUP}, ${Object.values(DAILY_USAGE_METRICS).join(', ')}, TRUE
     FROM snapshot_records
     GROUP BY 1, 2, 3, 4, 5
     ON CONFLICT (${DAILY_USAGE_KEYS}) DO UPDATE SET
       ${AGG_METRICS.map(metric => `${metric} = EXCLUDED.${metric}`).join(', ')}, tracks_requests = TRUE
     WHERE NOT existing.tracks_requests OR (${AGG_METRICS.map(metric => `existing.${metric}`).join(', ')})
       IS DISTINCT FROM (${AGG_METRICS.map(metric => `EXCLUDED.${metric}`).join(', ')})`,
      [startDate, endDate]
    );
    return { rows: result.rowCount || 0, startDate, endDate };
  });
  if (result.rows > 0) invalidateAggCoverageCache();
  return result;
}

// ---------- 全量回填 ----------

async function resolveBackfillBounds(startDate, endDate) {
  const normalize = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
  const columns = [];
  if (!startDate) columns.push("to_char(MIN(created_at), 'YYYY-MM-DD') AS min_date");
  if (!endDate) columns.push("to_char(MAX(created_at), 'YYYY-MM-DD') AS max_date");
  const bounds = columns.length
    ? (await pool.query(`SELECT ${columns.join(', ')} FROM usage_records`)).rows[0] ?? {}
    : {};
  return { minDate: startDate ? normalize(startDate) : bounds.min_date, maxDate: endDate ? normalize(endDate) : bounds.max_date };
}

/**
 * 一次性把现存全部历史按天聚合入表。
 * 按月切片、单批单事务、批间 sleep + 健康检查（连续两次非 200 中止）。
 * @param {object} opts { dryRun, startDate, endDate, batchIntervalMs }
 */
async function backfillDailyAgg({ dryRun = false, startDate = null, endDate = null, batchIntervalMs = 1500 } = {}) {
  const { minDate, maxDate } = await resolveBackfillBounds(startDate, endDate);
  if (!minDate || !maxDate) {
    logRetention('[回填] usage_records 无数据，跳过');
    return { aggregated: 0, months: 0, dryRun };
  }
  const chunks = monthChunks(minDate, maxDate);
  let totalRows = 0;
  let aborted = false;
  let previewEligibility = '';
  logRetention(`[回填] 开始${dryRun ? '（dry-run）' : ''}：${minDate} ~ ${maxDate}，共 ${chunks.length} 个月切片`);
  for (let i = 0; i < chunks.length; i++) {
    const { start, end } = chunks[i];
    if (!(await confirmAggBatchHealth())) {
      aborted = true;
      logRetention(`[回填] 中止：连续两次健康检查失败（${start} 切片前）`);
      break;
    }
    if (dryRun) {
      if (i === 0) {
        const { rows: [archive] } = await pool.query("SELECT to_regclass('usage_purged_daily_agg') IS NOT NULL AS available");
        if (archive.available) previewEligibility = `AND ${SNAPSHOT_ELIGIBILITY}`;
      }
      const probe = await pool.query(
        `SELECT COUNT(*)::int AS groups,
                COALESCE(SUM(cnt), 0)::bigint AS rows
         FROM (
           SELECT COUNT(*) AS cnt
           FROM usage_records
           WHERE created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')
           ${previewEligibility}
           GROUP BY ${DAILY_USAGE_GROUP}
         ) s`,
        [start, end]
      );
      const p = probe.rows[0] || {};
      totalRows += Number(p.rows || 0);
      logRetention(`[回填][dry-run] ${start} ~ ${end}: 明细 ${Number(p.rows || 0)} 行 → 聚合 ${p.groups} 组`);
    } else {
      if (i === 0) await prepareDailyAggTable();
      const r = await aggregateDateRange(start, end);
      totalRows += r.rows;
      logRetention(`[回填] ${start} ~ ${end}: upsert ${r.rows} 行`);
    }
    if (i < chunks.length - 1) await sleep(batchIntervalMs);
  }
  logRetention(`[回填] ${aborted ? '中止' : '完成'}：${dryRun ? '预计聚合' : '写入'} ${totalRows} 行${aborted ? '（未全部处理）' : ''}`);
  return { aggregated: totalRows, months: chunks.length, dryRun, aborted };
}

// ---------- 每日调度（03:05 聚合前一天；停机错过则启动补跑） ----------

/**
 * 补跑昨天及以前仍有未被快照覆盖的可聚合明细。
 * 旧快照没有请求归属，按聚合组合判断覆盖。每个自然日单独提交，批间等待并检查服务健康。
 */
async function runDailyAggCatchup() {
  const cfg = await getRetentionConfig({ fresh: true });
  if (!cfg.aggEnabled) {
    logRetention('[每日聚合] 跳过：retention.agg_enabled=false');
    return { skipped: true };
  }
  await prepareDailyAggTable();
  const today = shanghaiDateString();
  const { rows: dates } = await pool.query(
    `SELECT to_char(created_at::date, 'YYYY-MM-DD') AS date FROM usage_records
     WHERE created_at < $1::date AND ${SNAPSHOT_ELIGIBILITY}
       AND ${missingSnapshotMembership('usage_records.id')}
       AND NOT EXISTS (
         SELECT 1 FROM ${AGG_TABLE} snapshot
         WHERE NOT snapshot.tracks_requests AND snapshot.agg_date = usage_records.created_at::date
           AND snapshot.user_id = COALESCE(usage_records.user_id, 0)
           AND snapshot.model_id = COALESCE(usage_records.model_id, '')
           AND snapshot.api_key_id = COALESCE(usage_records.api_key_id, 0)
           AND snapshot.request_source = ${normalizedUsageSourceSql('usage_records.request_source')}
       )
     GROUP BY created_at::date ORDER BY created_at::date`,
    [today]
  );
  let total = 0;
  let aborted = false;
  for (const [index, { date }] of dates.entries()) {
    if (index > 0) await sleep(800);
    if (!(await confirmAggBatchHealth())) {
      aborted = true;
      logRetention(`[每日聚合] 中止：连续两次健康检查失败（${date} 前）`);
      break;
    }
    const r = await aggregateDateRange(date, date);
    total += r.rows;
    logRetention(`[每日聚合] ${date}: upsert ${r.rows} 行`);
  }
  logRetention(`[每日聚合] ${aborted ? '中止' : '完成'}：补跑 ${total} 行`);
  return { aggregated: total, aborted };
}

function reportSchedulerError(message) {
  Logger.warn(message);
  logRetention(message);
}

const dailyAggScheduler = createDailyTaskScheduler({
  hour: 3, minute: 5,
  run: runDailyAggCatchup,
  onError: (error, initial) => reportSchedulerError(`[每日聚合] ${initial ? '启动补跑失败' : '执行异常'}: ${error.message}`),
  onSchedule: next => Logger.info(`[每日聚合] 下次执行: ${next.toLocaleString()}`),
});

const retentionScheduler = createDailyTaskScheduler({
  hour: 4, minute: 5,
  async run() {
    const { runCompressOnce } = require('./usage-compress');
    const { runPurgeOnce } = require('./usage-purge');
    const { runExclusive } = require('./retention-runner');
    const result = await runExclusive('scheduled', async () => {
      await runCompressOnce({ scheduled: true });
      return runPurgeOnce();
    });
    logRetention(`[保留调度] 04:05 压缩与清除完成${result?.skipped ? `（${result.skipped}）` : ''}`);
  },
  onError: error => reportSchedulerError(`[保留调度] 执行异常: ${error.message}`),
  onSchedule: next => Logger.info(`[保留调度] 下次执行: ${next.toLocaleString()}`),
});

function startDailyAggScheduler() {
  if (!config.demo) dailyAggScheduler.start({ immediate: true });
}

function startRetentionScheduler() {
  if (!config.demo) retentionScheduler.start();
}

async function stopUsageAggSchedulers() {
  await Promise.all([dailyAggScheduler.stop(), retentionScheduler.stop()]);
}

module.exports = {
  AGG_TABLE,
  DEFAULT_DETAIL_WINDOW_DAYS,
  DEFAULT_COMPRESS_DAYS,
  getRetentionConfig,
  invalidateRetentionConfigCache,
  ensureUsageDailyAggTable,
  isAggTableReady,
  computeSplit,
  computeDualPlan,
  invalidateAggCoverageCache,
  addDays,
  monthChunks,
  isHealthy,
  aggregateDateRange,
  backfillDailyAgg,
  runDailyAggCatchup,
  startDailyAggScheduler,
  startRetentionScheduler,
  stopUsageAggSchedulers,
};
