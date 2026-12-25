'use strict';

/**
 * 预期倍率（展示专用）。
 *
 * 计费公式 weighted_tokens = (未缓存输入 + 缓存输入 × 缓存命中倍率 + 输出) × 计费倍率
 * 已经在加权 Token 内应用了缓存折扣，且自动倍率的计费倍率也是按含缓存权重的加权 Token 拟合的；
 * 展示层再乘一次 (1 − 命中率 × (1 − 缓存倍率)) 会造成重复折扣，把高缓存命中模型压到接近 0。
 * 因此预期倍率与计费倍率保持一致，缓存命中率仅作为参考信息在提示中展示。
 *
 * 缓存命中率取最近 30 天 usage_records 的 token 加权平均：
 *   hitRate = Σ cached_tokens / Σ prompt_tokens
 *
 * 本模块的输出只用于界面展示，绝不参与计费、配额扣减或任何记账逻辑。
 */

const { normalizeModelMultiplier, normalizeCacheMultiplier } = require('./billing');
const { cachedStatsQuery } = require('./stats-cache');
const Logger = require('../logger');

const HIT_RATE_WINDOW_DAYS = 30;
const HIT_RATE_TTL_MS = 60000;

/**
 * 各模型最近 30 天的 token 加权缓存命中率。
 * @returns {Promise<Map<string, number>>} model_id -> 命中率 (0..1)，无用量数据的模型不在 Map 中
 */
async function getModelCacheHitRates(db) {
  return cachedStatsQuery('model-cache-hit-rates:30d', async () => {
    try {
      const result = await db.query(`
        SELECT model_id,
               SUM(COALESCE(cached_tokens, 0))::numeric
                 / NULLIF(SUM(COALESCE(prompt_tokens, 0)), 0) AS hit_rate
        FROM usage_records
        WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')
        GROUP BY model_id
        HAVING SUM(COALESCE(prompt_tokens, 0)) > 0`, [HIT_RATE_WINDOW_DAYS]);
      const rates = new Map();
      for (const row of result.rows) {
        if (row.hit_rate == null) continue;
        rates.set(row.model_id, Math.min(Math.max(Number(row.hit_rate), 0), 1));
      }
      return rates;
    } catch (err) {
      // 展示用数据，查询失败时降级为「无数据」（预期倍率回退为计费倍率）
      Logger.warn(`[预期倍率] 缓存命中率统计失败，回退为计费倍率: ${err.message}`);
      return new Map();
    }
  }, HIT_RATE_TTL_MS);
}

/**
 * 展示用预期倍率与计费倍率一致（缓存折扣已在计费公式内生效一次，不重复折算）。
 * 仍返回归一化后的缓存倍率与命中率供提示框参考。
 */
function computeExpectedMultiplier(modelMultiplier, cacheMultiplier, hitRate) {
  const base = normalizeModelMultiplier(modelMultiplier);
  const cache = normalizeCacheMultiplier(cacheMultiplier);
  const rate = Number.isFinite(hitRate) ? Math.min(Math.max(hitRate, 0), 1) : 0;
  return { base, cache, rate, expected: base };
}

/**
 * 就地为一组模型行补充展示字段：
 *   expected_multiplier — 预期倍率
 *   cache_hit_rate      — 30 天命中率（窗口内无用量时为 null）
 *   cache_multiplier    — 归一化后的缓存命中倍率
 *
 * @param {object} db - pg pool 或 client
 * @param {Array<object>} rows - 模型行，需含 model_multiplier / cache_multiplier
 * @param {(row: object) => string} [idOf] - 取模型 id，默认 row.model_id ?? row.id
 */
async function attachExpectedMultiplier(db, rows, idOf = row => row.model_id ?? row.id) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const rates = await getModelCacheHitRates(db);
  for (const row of rows) {
    const id = idOf(row);
    const hitRate = rates.get(id);
    const { expected, cache, rate } = computeExpectedMultiplier(
      row.model_multiplier, row.cache_multiplier, hitRate);
    row.expected_multiplier = expected;
    row.cache_hit_rate = hitRate === undefined ? null : rate;
    row.cache_multiplier = cache;
  }
  return rows;
}

module.exports = {
  getModelCacheHitRates,
  computeExpectedMultiplier,
  attachExpectedMultiplier
};
