'use strict';

/**
 * 预期倍率（展示专用）。
 *
 * 预期倍率 = 计费倍率 × (1 − 缓存命中率 × (1 − 缓存命中倍率))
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
 * 由计费倍率、缓存命中倍率与命中率算出预期倍率。
 * 倍率为 0（无限制）时预期倍率也为 0；命中率缺失视为 0（预期 = 计费倍率）。
 */
function computeExpectedMultiplier(modelMultiplier, cacheMultiplier, hitRate) {
  const base = normalizeModelMultiplier(modelMultiplier);
  const cache = normalizeCacheMultiplier(cacheMultiplier);
  const rate = Number.isFinite(hitRate) ? Math.min(Math.max(hitRate, 0), 1) : 0;
  const expected = base === 0 ? 0 : base * (1 - rate * (1 - cache));
  return { base, cache, rate, expected };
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
