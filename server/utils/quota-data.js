const { pool } = require('../models/database');
const Logger = require('../logger');

// In-memory buffer for quota data, flushed periodically
const quotaBuffer = new Map();
const FLUSH_INTERVAL = 60000; // 1 minute
const FLUSH_BATCH_SIZE = 500;
let flushPromise = null;
let flushTimer = null;

/**
 * Record usage to the quota_data aggregation table.
 * Buffers writes and flushes periodically for performance.
 *
 * @param {number} userId
 * @param {string} modelName
 * @param {number} tokensUsed - 原始 token 数
 * @param {number} weightedTokens - 加权 token 数（统计用途）
 * @param {number} cost - 积分成本 (points)
 */
function recordQuotaData(userId, modelName, tokensUsed, weightedTokens, cost) {
  // Truncate to hour boundary
  const now = new Date();
  const hourKey = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours());
  mergeQuotaEntry({ user_id: userId, model_name: modelName, created_at: hourKey,
    token_used: tokensUsed, weighted_tokens: weightedTokens ?? tokensUsed, count: 1, quota: cost });
}

function mergeQuotaEntry(entry) {
  const key = `${entry.user_id}:${entry.model_name}:${entry.created_at.getTime()}`;
  const existing = quotaBuffer.get(key);
  if (existing) {
    existing.token_used += entry.token_used;
    existing.count += entry.count;
    existing.quota += entry.quota;
    existing.weighted_tokens += entry.weighted_tokens;
  } else {
    quotaBuffer.set(key, entry);
  }
}

function writeQuotaBatch(client, entries) {
  const values = [];
  const tuples = entries.map(entry => {
    const start = values.length + 1;
    values.push(entry.user_id, entry.model_name, entry.created_at, entry.token_used, entry.weighted_tokens, entry.count, entry.quota);
    return `(${Array.from({ length: 7 }, (_, offset) => `$${start + offset}`).join(', ')})`;
  });
  return client.query(`INSERT INTO quota_data (user_id, model_name, created_at, token_used, weighted_tokens, count, quota)
    VALUES ${tuples.join(', ')}
    ON CONFLICT (user_id, model_name, created_at) DO UPDATE SET
      token_used = quota_data.token_used + EXCLUDED.token_used,
      weighted_tokens = quota_data.weighted_tokens + EXCLUDED.weighted_tokens,
      count = quota_data.count + EXCLUDED.count,
      quota = quota_data.quota + EXCLUDED.quota`, values);
}

/**
 * Flush buffered quota data to database.
 */
async function flushQuotaData() {
  if (flushPromise) return flushPromise;
  if (quotaBuffer.size === 0) return { flushed: 0 };
  const entries = Array.from(quotaBuffer.keys()).sort().map(key => quotaBuffer.get(key));
  quotaBuffer.clear();
  flushPromise = (async () => {
    let client;
    let transactionOpen = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      transactionOpen = true;
      for (let offset = 0; offset < entries.length; offset += FLUSH_BATCH_SIZE) {
        await writeQuotaBatch(client, entries.slice(offset, offset + FLUSH_BATCH_SIZE));
      }
      await client.query('COMMIT');
    } catch (err) {
      if (transactionOpen) {
        try { await client.query('ROLLBACK'); } catch (_) {}
      }
      for (const entry of entries) mergeQuotaEntry(entry);
      Logger.error(`[QuotaData] 刷新失败，已将 ${entries.length} 条记录放回缓冲区: ${err.message}`);
      throw err;
    } finally { client?.release(); }
    Logger.info(`[QuotaData] 已刷新 ${entries.length} 条聚合记录`);
    return { flushed: entries.length };
  })();
  try { return await flushPromise; } finally { flushPromise = null; }
}

// Periodic flush
function startQuotaDataFlush() {
  if (flushTimer) return flushTimer;
  flushTimer = setInterval(() => { void flushQuotaData().catch(() => {}); }, FLUSH_INTERVAL);
  flushTimer.unref?.();
  return flushTimer;
}
startQuotaDataFlush();

// Graceful shutdown：flush 后必须退出，否则 SIGINT/SIGTERM 处理器会吞掉默认终止行为，
// 进程带着监听端口继续存活（MCSM 优雅重启卡 busy 的根因）
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(0), 5000);
  if (forceExit.unref) forceExit.unref();
  await stopQuotaData();
  process.exit(0);
}
// Embedded hosts own their process lifecycle; never install exit handlers there.
if (process.env.CR_EMBEDDED !== '1') {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

async function stopQuotaData() {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
  try {
    do { await flushQuotaData(); } while (quotaBuffer.size > 0);
  } catch (err) {
    // flushQuotaData already logs and re-buffers failures
  }
}

module.exports = { recordQuotaData, flushQuotaData, startQuotaDataFlush, stopQuotaData };
