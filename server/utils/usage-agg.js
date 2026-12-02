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
 * - upsert 是「整日重算替换」语义：聚合 SELECT 每次覆盖完整一天，重复执行幂等，
 *   不会把两次运行的数字累加翻倍。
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
const { withTransaction } = require('./postgres-transaction');
const { normalizedUsageSourceSql } = require('./usage-request-source-sql');

const AGG_TABLE = 'usage_daily_agg';
const AGG_COVERAGE_TTL_MS = 30000;
const HEALTH_PORT = (config.app && config.app.port) || 20003;
const AGG_METRICS = [
  'request_count', 'tokens_used', 'cached_tokens', 'weighted_tokens', 'cost',
  'latency_sum', 'latency_count', 'prompt_tokens', 'completion_tokens',
];
const AGG_GROUP_KEYS = `created_at::date, COALESCE(user_id, 0), COALESCE(model_id, ''),
        COALESCE(api_key_id, 0), ${normalizedUsageSourceSql('request_source')}`;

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
      UNIQUE (agg_date, user_id, model_id, api_key_id, request_source)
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

// ---------- 聚合 upsert ----------

/**
 * 聚合 [startDate, endDate]（含，整日历日）并 upsert 入表。
 * 替换语义保证幂等。返回 { rows, startDate, endDate }（rows 仅计实际新增或变更的行）。
 */
async function aggregateDateRange(startDate, endDate) {
  const result = await withTransaction(pool, async client => {
    await archiveProviderUsage(client, { start: startDate, end: endDate });
    const result = await client.query(
      `INSERT INTO ${AGG_TABLE} AS existing
       (agg_date, user_id, model_id, api_key_id, request_source, ${AGG_METRICS.join(', ')})
     SELECT ${AGG_GROUP_KEYS},
        COUNT(*)::bigint,
        COALESCE(SUM(tokens_used), 0)::bigint,
        COALESCE(SUM(cached_tokens), 0)::bigint,
        COALESCE(SUM(weighted_tokens), 0)::bigint,
        COALESCE(SUM(cost), 0)::numeric,
        COALESCE(SUM(latency_ms), 0)::bigint,
        COUNT(latency_ms)::int,
        COALESCE(SUM(prompt_tokens), 0)::bigint,
        COALESCE(SUM(completion_tokens), 0)::bigint
     FROM usage_records
     WHERE created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')
     GROUP BY 1, 2, 3, 4, 5
     ON CONFLICT (agg_date, user_id, model_id, api_key_id, request_source) DO UPDATE SET
       ${AGG_METRICS.map(metric => `${metric} = EXCLUDED.${metric}`).join(', ')}
     WHERE (${AGG_METRICS.map(metric => `existing.${metric}`).join(', ')})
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
  let consecutiveFailures = 0;
  let aborted = false;
  logRetention(`[回填] 开始${dryRun ? '（dry-run）' : ''}：${minDate} ~ ${maxDate}，共 ${chunks.length} 个月切片`);
  for (let i = 0; i < chunks.length; i++) {
    const { start, end } = chunks[i];
    if (!(await isHealthy())) {
      consecutiveFailures++;
      if (consecutiveFailures >= 2) {
        aborted = true;
        logRetention(`[回填] 中止：连续两次健康检查失败（${start} 切片前）`);
        break;
      }
    } else {
      consecutiveFailures = 0;
    }
    if (dryRun) {
      const probe = await pool.query(
        `SELECT COUNT(*)::int AS groups,
                COALESCE(SUM(cnt), 0)::bigint AS rows
         FROM (
           SELECT COUNT(*) AS cnt
           FROM usage_records
           WHERE created_at >= $1::date AND created_at < ($2::date + INTERVAL '1 day')
           GROUP BY ${AGG_GROUP_KEYS}
         ) s`,
        [start, end]
      );
      const p = probe.rows[0] || {};
      totalRows += Number(p.rows || 0);
      logRetention(`[回填][dry-run] ${start} ~ ${end}: 明细 ${Number(p.rows || 0)} 行 → 聚合 ${p.groups} 组`);
    } else {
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
 * 补跑缺失的天：从 MAX(agg_date)+1 到昨天，逐日小事务 + 批间 sleep + 健康检查。
 * 表为空时不补历史（历史由回填脚本负责），只等 03:05 日常执行。
 */
async function runDailyAggCatchup() {
  const cfg = await getRetentionConfig({ fresh: true });
  if (!cfg.aggEnabled) {
    logRetention('[每日聚合] 跳过：retention.agg_enabled=false');
    return { skipped: true };
  }
  const maxRow = await pool.query(`SELECT to_char(MAX(agg_date), 'YYYY-MM-DD') AS max_d FROM ${AGG_TABLE}`);
  const from = maxRow.rows[0] && maxRow.rows[0].max_d ? addDays(String(maxRow.rows[0].max_d), 1) : null;
  const today = shanghaiDateString();
  const yesterday = addDays(today, -1);
  if (!from) {
    logRetention('[每日聚合] usage_daily_agg 为空：历史由回填脚本负责，本次跳过');
    return { noop: true };
  }
  if (from > yesterday) {
    logRetention(`[每日聚合] 无需补跑（max=${from}，昨天=${yesterday}）`);
    return { noop: true };
  }
  let total = 0;
  let aborted = false;
  let processed = false;
  let cursor = from;
  while (cursor <= yesterday) {
    const { rows: [next] } = await pool.query(
      `SELECT to_char(created_at, 'YYYY-MM-DD') AS next_date FROM usage_records
       WHERE created_at >= $1::date AND created_at < $2::date
       ORDER BY created_at LIMIT 1`,
      [cursor, today]
    );
    if (!next) break;
    if (processed) await sleep(800);
    const { next_date: date } = next;
    if (!(await isHealthy())) {
      await sleep(800);
      if (!(await isHealthy())) {
        aborted = true;
        logRetention(`[每日聚合] 中止：连续两次健康检查失败（${date} 前）`);
        break;
      }
    }
    const r = await aggregateDateRange(date, date);
    total += r.rows;
    processed = true;
    logRetention(`[每日聚合] ${date}: upsert ${r.rows} 行`);
    cursor = addDays(date, 1);
  }
  logRetention(`[每日聚合] ${aborted ? '中止' : '完成'}：补跑 ${total} 行`);
  return { aggregated: total, aborted };
}

function scheduleNextDailyAgg() {
  if (aggSchedulersStopped) return;
  const now = new Date();
  const next = new Date(now);
  // 进程时区已固定为 Asia/Shanghai（utils/timezone），本地 03:05 即上海 03:05
  next.setHours(3, 5, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  const delay = next.getTime() - now.getTime();
  dailyAggSchedulerTimer = setTimeout(() => {
    dailyAggSchedulerTimer = null;
    dailyAggRunPromise = runDailyAggCatchup().catch((err) => {
      Logger.warn(`[每日聚合] 执行异常: ${err.message}`);
      logRetention(`[每日聚合] 执行异常: ${err.message}`);
    }).finally(() => {
      dailyAggRunPromise = null;
      if (!aggSchedulersStopped) scheduleNextDailyAgg();
    });
  }, delay);
  dailyAggSchedulerTimer.unref?.();
  Logger.info(`[每日聚合] 下次执行: ${next.toLocaleString()}`);
}

/** 调度保留任务：每天 04:05 执行压缩与清除，任务结果统一写 retention.log。 */
let retentionSchedulerStarted = false;
let dailyAggSchedulerTimer = null;
let retentionSchedulerTimer = null;
let dailyAggRunPromise = null;
let retentionRunPromise = null;
let aggSchedulersStopped = false;
function startRetentionScheduler() {
  if (config.demo || retentionSchedulerStarted) return;
  aggSchedulersStopped = false;
  retentionSchedulerStarted = true;
  const schedule = () => {
    if (aggSchedulersStopped) return;
    const now = new Date();
    const next = new Date(now);
    next.setHours(4, 5, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    retentionSchedulerTimer = setTimeout(async () => {
      retentionSchedulerTimer = null;
      retentionRunPromise = (async () => {
        try {
          const { runCompressOnce } = require('./usage-compress');
          const { runPurgeOnce } = require('./usage-purge');
          const { runExclusive } = require('./retention-runner');
          const result = await runExclusive('scheduled', async () => {
            await runCompressOnce({ scheduled: true });
            return runPurgeOnce();
          });
          logRetention(`[保留调度] 04:05 压缩与清除完成${result?.skipped ? `（${result.skipped}）` : ''}`);
        } catch (err) {
          Logger.warn(`[保留调度] 执行异常: ${err.message}`);
          logRetention(`[保留调度] 执行异常: ${err.message}`);
        }
      })().finally(() => {
        retentionRunPromise = null;
        if (!aggSchedulersStopped) schedule();
      });
    }, next.getTime() - now.getTime());
    retentionSchedulerTimer.unref?.();
    Logger.info(`[保留调度] 下次执行: ${next.toLocaleString()}`);
  };
  schedule();
}

/** 非 demo 模式：启动即补跑一次（停机错过 03:05 的兜底），随后按日调度 */
function startDailyAggScheduler() {
  if (config.demo) return;
  aggSchedulersStopped = false;
  dailyAggRunPromise = runDailyAggCatchup().catch((err) => {
    Logger.warn(`[每日聚合] 启动补跑失败: ${err.message}`);
    logRetention(`[每日聚合] 启动补跑失败: ${err.message}`);
  }).finally(() => { dailyAggRunPromise = null; });
  scheduleNextDailyAgg();
}

async function stopUsageAggSchedulers() {
  aggSchedulersStopped = true;
  retentionSchedulerStarted = false;
  if (dailyAggSchedulerTimer) clearTimeout(dailyAggSchedulerTimer);
  if (retentionSchedulerTimer) clearTimeout(retentionSchedulerTimer);
  dailyAggSchedulerTimer = null;
  retentionSchedulerTimer = null;
  await Promise.all([dailyAggRunPromise, retentionRunPromise].filter(Boolean));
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
