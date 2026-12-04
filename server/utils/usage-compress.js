/**
 * 数据保留 Phase 2（任务书 .hermes/plans/20260827_phase2_compress.md）：
 * 会话增量压缩（delta 存储）。
 *
 * 原理：同一会话（plugin_meta->'attribution'->>'sessionId'）内客户端每请求重放全量
 * 上下文，messages 是前缀累积。把第 2 条起的记录改写为「相对前一条新增尾部」（delta），
 * 渲染时保留上一条的公共前缀，再接上当前尾部，保留请求边界。
 * 每段连续 delta 最多 31 条，随后写入完整锚点，限制新压缩会话的分页回溯范围。
 *
 * 数据模型（usage_records 新增列，全部 IF NOT EXISTS 单条执行）：
 * - storage_mode：'full'（完整存储，含压缩锚点）| 'delta'（相对前一条的尾部）| NULL（未压缩记录）
 * - delta_seq：压缩链内序号；后到的独立完整记录不参与原压缩链
 * - orig_ctx_msgs / orig_ctx_bytes：压缩前 messages 数组长度与紧凑 JSON 的 UTF-8 字节数，
 *   上下文压力曲线直读（Phase 4）；usage_message_analysis 有 usage_id 外键，压缩不动它
 * - plugin_meta->'attribution'.archived=true + compressedAt=now 标记记录已归档
 *
 * 安全纪律：DDL 全部 IF NOT EXISTS 单条执行；压缩分批 + 批间 sleep（2000ms）+
 * 每个会话使用独立事务，批前健康检查在重试耗尽后中止。
 * 全程 retention.log。
 */

const { pool } = require('../models/database');
const Logger = require('../logger');
const { logRetention } = require('./retention-log');
const { getRetentionConfig } = require('./retention-config');
const { confirmRetentionHealth } = require('./retention-health');
const { APP_TIMEZONE } = require('./timezone');
const { ATTRIBUTION_SESSION_ID, SESSION_ID, SESSION_ARCHIVED } = require('./usage-retention-sql');
const { createSessionEncoder, buildCompressionPlan, expandSessionMessages } = require('./usage-compress-codec');
const { withTransaction } = require('./postgres-transaction');
const { withReadSnapshot } = require('./postgres-read-snapshot');
const { sessionKeySql } = require('./usage-session-sql');

const GB = 1024 * 1024 * 1024;
// 大小阈值模式：压缩到表大小回落到阈值的 90% 以下才算达标
const SIZE_RECOVER_RATIO = 0.9;
// 手动 runCompressOnce 单次运行的总会话数上限（可被 opts 覆盖）
const DEFAULT_MAX_TOTAL_SESSIONS = 200;
const CANDIDATE_WINDOW_SIZE = 200;
const MESSAGE_BATCH_SIZE = 16;
const MAX_WRITE_BATCH_BYTES = 4 * 1024 * 1024;
const MIN_BATCH_SESSION_RECORDS = 2;
const SESSION_SKIP_REASONS = {
  'no-records': '无记录',
  'already-archived': '已全部归档',
  'too-few-records': '记录不足',
  'too-recent': '待归档记录尚未达到年龄阈值',
};

// ---------- DDL（幂等） ----------

/** 加列（任务书 A）：IF NOT EXISTS 单条执行，重复调用无副作用 */
let compressionSchema;

function ensureUsageCompressColumns() {
  compressionSchema ??= addCompressionColumns().catch(error => {
    compressionSchema = undefined;
    throw error;
  });
  return compressionSchema;
}

async function addCompressionColumns() {
  await pool.query(`ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS storage_mode text DEFAULT 'full'`);
  await pool.query(`ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS delta_seq int`);
  await pool.query(`ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS orig_ctx_msgs int`);
  await pool.query(`ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS orig_ctx_bytes bigint`);
  await pool.query(`ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS delta_base int`);
}

// ---------- 工具 ----------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatBytes(n) {
  if (n >= GB) return `${(n / GB).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

async function tableSizeBytes() {
  const r = await pool.query(`SELECT pg_total_relation_size('usage_records') AS bytes`);
  return Number((r.rows[0] && r.rows[0].bytes) || 0);
}

async function loadSessionRecords(db, sessionId, lockRows, cutoff) {
  const r = await db.query(`
    SELECT id, (${SESSION_ARCHIVED}) IS TRUE AS archived, user_id, ${sessionKeySql()} AS session_key,
      created_at < $2::timestamp AS old_enough
    FROM usage_records
    WHERE md5(${ATTRIBUTION_SESSION_ID}) = md5($1::text) AND ${ATTRIBUTION_SESSION_ID} = $1
    ORDER BY created_at ASC, id ASC
    ${lockRows ? 'FOR UPDATE' : ''}
  `, [sessionId, cutoff]);
  return r.rows;
}

async function* readSessionMessages(db, metadata) {
  for (let offset = 0; offset < metadata.length; offset += MESSAGE_BATCH_SIZE) {
    const ids = metadata.slice(offset, offset + MESSAGE_BATCH_SIZE).map(row => row.id);
    const { rows } = await db.query(`
      SELECT usage.id, usage.messages
      FROM unnest($1::bigint[]) WITH ORDINALITY AS requested(id, position)
      JOIN usage_records usage ON usage.id = requested.id
      ORDER BY requested.position
    `, [ids]);
    for (const [index, id] of ids.entries()) {
      const row = rows[index];
      if (!row || String(row.id) !== String(id)) throw new Error(`会话记录读取不一致: ${id}`);
      const { user_id, session_key } = metadata[offset + index];
      yield { ...row, userId: user_id, sessionKey: session_key };
    }
  }
}

async function writeSessionMessages(client, encodedRows, compressedAt, sessionId) {
  const { rowCount } = await client.query(`
    UPDATE usage_records usage
    SET messages = batch.messages,
        storage_mode = batch.storage_mode,
        delta_seq = batch.delta_seq,
        delta_base = batch.delta_base,
        orig_ctx_msgs = batch.orig_ctx_msgs,
        orig_ctx_bytes = batch.orig_ctx_bytes,
        plugin_meta = jsonb_set(
          jsonb_set(COALESCE(usage.plugin_meta, '{}'::jsonb), '{attribution,compressedAt}', to_jsonb($2::text)),
          '{attribution,archived}', 'true'::jsonb)
    FROM jsonb_to_recordset($1::jsonb) AS batch(id bigint, messages jsonb, storage_mode text,
      delta_seq integer, delta_base integer, orig_ctx_msgs integer, orig_ctx_bytes bigint)
    WHERE usage.id = batch.id AND ${ATTRIBUTION_SESSION_ID} = $3
  `, [`[${encodedRows.join(',')}]`, compressedAt, sessionId]);
  if (rowCount !== encodedRows.length) throw new Error('会话压缩写入数量不一致');
}

// ---------- 导出 1：可压缩会话清单 ----------

/**
 * 读取压缩任务的年龄阈值，保留数据库的微秒精度供各候选页复用。
 */
async function readCompressionCutoff(limitDays) {
  if (!(limitDays > 0)) return null;
  const { rows: [row] } = await pool.query(
    `SELECT to_char((NOW() AT TIME ZONE '${APP_TIMEZONE}') - ($1::int * INTERVAL '1 day'), 'YYYY-MM-DD HH24:MI:SS.US') AS cutoff`,
    [limitDays]
  );
  return row.cutoff;
}

async function readCompressibleSessions(cutoff, batchSize, after) {
  const params = [];
  const pending = `FILTER (WHERE (${SESSION_ARCHIVED}) IS NOT TRUE)`;
  const firstPending = `MIN(u.created_at) ${pending}`;
  const pendingCount = `COUNT(*) ${pending}`;
  const minRecords = batchMinRecords(cutoff);
  const ageFilter = cutoff === null ? '' : `AND ${firstPending} < $${params.push(cutoff)}::timestamp`;
  let cursorFilter = '';
  if (after) {
    const sessionParam = `$${params.push(after.sessionId)}`;
    cursorFilter = after.cursorTime === null
      ? `AND ${firstPending} IS NULL AND ${SESSION_ID} > ${sessionParam}`
      : `AND (${firstPending} IS NULL OR (${firstPending}, ${SESSION_ID}) > ($${params.push(after.cursorTime)}, ${sessionParam}))`;
  }
  const r = await pool.query(`
    SELECT ${SESSION_ID} AS session_id, ${firstPending} AS first_ts,
      CASE WHEN isfinite(${firstPending}) THEN to_char(${firstPending}, 'YYYY-MM-DD HH24:MI:SS.US AD')
        ELSE (${firstPending})::text END AS cursor_time,
      (${pendingCount})::int AS record_count
    FROM usage_records u
    WHERE ${SESSION_ID} IS NOT NULL
    GROUP BY 1
    HAVING COUNT(*) >= ${minRecords}
      AND ${pendingCount} > 0
      ${ageFilter}
      ${cursorFilter}
    ORDER BY first_ts ASC NULLS LAST, session_id ASC
    LIMIT $${params.length + 1}
  `, [...params, batchSize]);
  return r.rows.map((row) => ({
    sessionId: row.session_id,
    firstTs: row.first_ts,
    cursorTime: row.cursor_time,
    recordCount: Number(row.record_count || 0),
  }));
}

function batchMinRecords(cutoff) {
  // 按年龄归档也要覆盖单条会话，否则记录始终无法进入到期清理。
  return cutoff === null ? MIN_BATCH_SESSION_RECORDS : 1;
}

/** 按会话最早待归档记录排序。limitDays <= 0 时不限年龄。 */
async function findCompressibleSessions(limitDays = 14, batchSize = 20) {
  const sessions = await readCompressibleSessions(await readCompressionCutoff(limitDays), batchSize);
  return sessions.map(({ sessionId, firstTs, recordCount }) => ({ sessionId, firstTs, recordCount }));
}

// ---------- 导出 2：压缩单个会话（单会话事务） ----------

/**
 * 归档一个会话的待处理记录。已有压缩链时，迟到记录以独立完整记录归档。
 * @returns {Promise<{sessionId, recordCount, compressedCount, originalBytes,
 *   deltaBytes, savedBytes, skipped?: string}>}
 */
async function compressSession(sessionId, { dryRun = false, minRecords = 1, cutoff = null } = {}) {
  await ensureUsageCompressColumns();
  let result;
  try {
    const runInTransaction = dryRun ? withReadSnapshot : withTransaction;
    result = await runInTransaction(pool, client => encodeSession(client, sessionId, !dryRun, minRecords, cutoff));
  } catch (err) {
    Logger.error(`[压缩] 会话 ${sessionId} 处理失败: ${err.message}`);
    throw err;
  }
  if (result.skipped) {
    logRetention(`[压缩] 会话 ${sessionId} ${SESSION_SKIP_REASONS[result.skipped]}，跳过`);
  } else {
    logRetention(`[压缩]${dryRun ? '[dry-run]' : ''} 会话 ${sessionId}：${result.recordCount} 条记录，压缩 ${result.compressedCount} 行，节省 ${formatBytes(result.savedBytes)}`);
  }
  return result;
}

async function encodeSession(db, sessionId, persist, minRecords, cutoff) {
  const sessionRecords = await loadSessionRecords(db, sessionId, persist, cutoff);
  const metadata = sessionRecords.filter(row => !row.archived);
  const hasArchived = metadata.length < sessionRecords.length;
  const recordCount = metadata.length;
  let skipped;
  if (!recordCount) skipped = hasArchived ? 'already-archived' : 'no-records';
  else if (sessionRecords.length < minRecords) skipped = 'too-few-records';
  else if (cutoff !== null && !metadata.some(row => row.old_enough)) skipped = 'too-recent';
  if (skipped) return { sessionId, recordCount, compressedCount: 0, originalBytes: 0, deltaBytes: 0, savedBytes: 0, skipped };

  let compressedCount = 0;
  let originalBytes = 0;
  let deltaBytes = 0;
  const pending = [];
  let pendingBytes = 2;
  const compressedAt = persist ? new Date().toISOString() : null;
  const encode = createSessionEncoder({ serializeForWrite: persist, standalone: hasArchived });
  async function flushPending() {
    await writeSessionMessages(db, pending, compressedAt, sessionId);
    pending.length = 0;
    pendingBytes = 2;
  }

  for await (const rec of readSessionMessages(db, metadata)) {
    const { row, storedBytes, writeJson, writeBytes } = encode(rec);
    if (row.storage_mode === 'delta') compressedCount++;
    originalBytes += row.orig_ctx_bytes;
    deltaBytes += storedBytes;
    if (persist) {
      if (pending.length && pendingBytes + 1 + writeBytes > MAX_WRITE_BATCH_BYTES) await flushPending();
      pendingBytes += writeBytes + (pending.length ? 1 : 0);
      pending.push(writeJson);
      if (pending.length === MESSAGE_BATCH_SIZE || pendingBytes >= MAX_WRITE_BATCH_BYTES) await flushPending();
    }
  }
  if (pending.length) await flushPending();
  return { sessionId, recordCount, compressedCount, originalBytes, deltaBytes, savedBytes: originalBytes - deltaBytes };
}

// ---------- 导出 3：批量压缩（分批 + sleep + 健康检查） ----------

/**
 * 批量压缩：循环 findCompressibleSessions → compressSession，累计统计。
 * 批间等待 2000ms，每批前检查健康，短暂失败后重试。
 * dryRun 只统计不写库。sizeGb>0 时每批后检查表大小，回落到阈值 90% 以下即停。
 * @returns {Promise<{sessions, records, savedBytes, batches, aborted, dryRun}>}
 */
async function compressBatch(limitDays = 14, { maxSessions = 20, dryRun = false, sizeGb = 0, maxTotalSessions = 0, healthCheckRetries = 2, checkHealth = true } = {}) {
  await ensureUsageCompressColumns();
  let totalSessions = 0;
  let totalRecords = 0;
  let totalSaved = 0;
  let batches = 0;
  let aborted = false;
  const maxHealthCheckRetries = Math.max(0, Math.ceil(Number(healthCheckRetries) || 0));
  let after;
  let candidates = [];
  let candidateOffset = 0;
  let exhausted = false;
  const cutoff = await readCompressionCutoff(limitDays);
  const minRecords = batchMinRecords(cutoff);

  while (true) {
    const remaining = maxTotalSessions > 0 ? maxTotalSessions - totalSessions : Infinity;
    const batchSize = Math.min(maxSessions, remaining);
    if (candidateOffset === candidates.length && !exhausted) {
      // 补取时保留一个完整候选窗口，避免连续跳过会话时反复扫描历史。
      const windowSize = after ? Math.max(CANDIDATE_WINDOW_SIZE, batchSize)
        : Math.min(Math.max(CANDIDATE_WINDOW_SIZE, batchSize), remaining);
      candidates = await readCompressibleSessions(cutoff, windowSize, after);
      candidateOffset = 0;
      exhausted = candidates.length < windowSize;
      after = candidates.at(-1) ?? after;
    }
    const sessions = candidates.slice(candidateOffset, candidateOffset + batchSize);
    candidateOffset += sessions.length;
    if (checkHealth && !(await confirmRetentionHealth({
      retries: maxHealthCheckRetries,
      delayMs: 1000,
      onRetry: attempt => logRetention(`[压缩] 健康检查失败，等待重试 ${attempt}/${maxHealthCheckRetries}`),
    }))) {
      aborted = true;
      logRetention('[压缩] 中止：健康检查重试后仍失败');
      break;
    }

    if (!sessions.length) break;

    let batchRecords = 0;
    let batchSaved = 0;
    for (const s of sessions) {
      const r = await compressSession(s.sessionId, { dryRun, minRecords, cutoff });
      if (r.skipped) continue;
      totalRecords += r.compressedCount || 0;
      batchRecords += r.compressedCount || 0;
      totalSaved += r.savedBytes || 0;
      batchSaved += r.savedBytes || 0;
      totalSessions++;
    }
    batches++;
    logRetention(`[压缩]${dryRun ? '[dry-run]' : ''} 第 ${batches} 批：会话 ${sessions.length} 个，压缩行 ${batchRecords}，节省 ${formatBytes(batchSaved)}`);

    if (sizeGb > 0) {
      const sizeBytes = await tableSizeBytes();
      if (sizeBytes <= sizeGb * GB * SIZE_RECOVER_RATIO) {
        logRetention(`[压缩] 表大小已回落至阈值 90% 以下（${formatBytes(sizeBytes)}），停止`);
        break;
      }
    }
    if (maxTotalSessions > 0 && totalSessions >= maxTotalSessions) {
      logRetention(`[压缩] 达到单次运行会话数上限（${maxTotalSessions}），停止`);
      break;
    }
    if (exhausted && candidateOffset === candidates.length) break;
    await sleep(2000);
  }

  logRetention(`[压缩] ${aborted ? '中止' : '完成'}：共处理会话 ${totalSessions} 个，压缩行 ${totalRecords}，节省 ${formatBytes(totalSaved)}${dryRun ? '（dry-run，未写库）' : ''}`);
  return { sessions: totalSessions, records: totalRecords, savedBytes: totalSaved, batches, aborted, dryRun };
}

// ---------- 手动触发（Phase 4 /admin 界面接入点） ----------

/**
 * 手动触发一次压缩（Phase 4 /admin 界面只用这个函数，界面本任务不做）。
 * 时长和大小任一达标即触发。表大小超限时不限会话年龄，最老优先，
 * 回落到大小阈值的 90% 以下即停；双阈值关闭时仅允许手动执行。
 */
async function runCompressOnce(opts = {}) {
  const cfg = await getRetentionConfig({ fresh: true });
  const limitDays = opts.limitDays !== undefined ? opts.limitDays : cfg.compressDays;
  const sizeGb = opts.sizeGb !== undefined ? opts.sizeGb : cfg.compressSizeGb;
  const batchOptions = {
    maxSessions: opts.maxSessions || 20,
    dryRun: Boolean(opts.dryRun),
    maxTotalSessions: opts.maxTotalSessions !== undefined ? opts.maxTotalSessions : DEFAULT_MAX_TOTAL_SESSIONS,
    checkHealth: opts.checkHealth !== false,
  };

  if (sizeGb > 0) {
    const sizeBytes = await tableSizeBytes();
    if (sizeBytes > sizeGb * GB) {
      logRetention(`[压缩] 大小触发：表大小 ${formatBytes(sizeBytes)} > ${sizeGb} GB，按最老会话压缩至阈值 90% 以下`);
      return compressBatch(0, { ...batchOptions, sizeGb });
    }
    if (limitDays === 0) {
      logRetention(`[压缩] 跳过：表大小 ${formatBytes(sizeBytes)} 未超过阈值 ${sizeGb} GB 且时长阈值已禁用`);
      return { skipped: 'size-under-threshold', sizeBytes, sessions: 0, records: 0, savedBytes: 0 };
    }
  }
  if (limitDays === 0 && opts.scheduled) {
    logRetention('[压缩] 跳过：时长和大小阈值均为 0');
    return { skipped: 'disabled', sessions: 0, records: 0, savedBytes: 0 };
  }
  logRetention(limitDays > 0 ? `[压缩] 年龄触发：compressDays=${limitDays} 天` : '[压缩] 手动触发：不限会话年龄');
  return compressBatch(limitDays, batchOptions);
}

module.exports = {
  ensureUsageCompressColumns,
  findCompressibleSessions,
  compressSession,
  compressBatch,
  expandSessionMessages,
  runCompressOnce,
  buildCompressionPlan,
};
