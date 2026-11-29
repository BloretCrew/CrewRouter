'use strict';

// 网关实现：rateLimitStore, rateLimitCleanupTimer, startMaintenanceTimers, apiKeyCache, API_KEY_CACHE_TTL, apiKeyCleanupTimer, startApiKeyCleanupTimer, getCachedApiKey, setCachedApiKey, invalidateUserApiKeyCache, invalidateApiKeyCacheByKeyId, effectiveRateLimit, checkRateLimit, adjustBillingCost

const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');

// 内存中的速率限制存储
const rateLimitStore = new Map();

// 清理过期的速率限制记录（每分钟清理一次）
let rateLimitCleanupTimer = null;

function startMaintenanceTimers() {
  if (rateLimitCleanupTimer) return;
  rateLimitCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, record] of rateLimitStore) {
      if (now - record.windowStart > 120000) rateLimitStore.delete(key);
    }
  }, 60000);
  rateLimitCleanupTimer.unref?.();
}

startMaintenanceTimers();

// API Key 验证缓存（性能优化：减少数据库查询）
const apiKeyCache = new Map();

const API_KEY_CACHE_TTL = 60000;

// 60 秒缓存
// 清理过期的 API Key 缓存（每分钟清理一次）
let apiKeyCleanupTimer = null;

function startApiKeyCleanupTimer() {
  if (apiKeyCleanupTimer) return;
  apiKeyCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of apiKeyCache) {
      if (now - entry.timestamp > API_KEY_CACHE_TTL * 2) apiKeyCache.delete(key);
    }
  }, 60000);
  apiKeyCleanupTimer.unref?.();
}

startApiKeyCleanupTimer();

// 获取缓存的 API Key 验证结果
function getCachedApiKey(apiKey) {
  const entry = apiKeyCache.get(apiKey);
  if (!entry) return null;

  const now = Date.now();
  if (now - entry.timestamp > API_KEY_CACHE_TTL) {
    apiKeyCache.delete(apiKey);
    return null;
  }

  return entry.data;
}

// 设置 API Key 缓存
function setCachedApiKey(apiKey, data) {
  apiKeyCache.set(apiKey, {
    data: data,
    timestamp: Date.now()
  });
}

// 失效指定用户的 API Key 缓存（余额变化时调用）
function invalidateUserApiKeyCache(userId) {
  for (const [key, entry] of apiKeyCache) {
    if (entry.data.userId === userId) {
      apiKeyCache.delete(key);
    }
  }
}

// 失效指定 API Key 的缓存（签名配置变化时调用）
function invalidateApiKeyCacheByKeyId(keyId) {
  for (const [key, entry] of apiKeyCache) {
    if (entry.data.keyId === keyId) {
      apiKeyCache.delete(key);
    }
  }
}

// 计费调整钩子：插件可按 倍率/固定额/重写 修改单次扣费（billing:calculate）
async function adjustBillingCost(weightedTokens, pointsCost, meta) {
  if (!pluginHooks.hasSubscribers('billing:calculate')) return pointsCost;
  try {
    const out = await pluginHooks.apply('billing:calculate', { cost: pointsCost, ratio: 1, weightedTokens }, meta);
    let ratio = Number(out?.ratio);
    if (!Number.isFinite(ratio) || ratio < 0) ratio = 1;
    let cost = Number(out?.cost);
    if (Number.isFinite(cost) && cost >= 0) return cost;
    return Number(pointsCost) * ratio;
  } catch (err) {
    Logger.warn(`[billing:calculate] 钩子异常: ${err.message}`);
    return pointsCost;
  }
}

// 策略下发的 RPM/TPM 与用户/模型限制取较小值。
function effectiveRateLimit(baseLimit, policyLimit) {
  const base = Number(baseLimit) || 0;
  const policy = Number(policyLimit) || 0;
  if (base > 0 && policy > 0) return Math.min(base, policy);
  return base > 0 ? base : policy;
}

// 速率限制检查
function checkRateLimit(key, rpmLimit, tpmLimit, tokenCount) {
  const now = Date.now();
  let record = rateLimitStore.get(key);

  if (!record || now - record.windowStart > 60000) {
    record = { windowStart: now, requests: 0, tokens: 0 };
    rateLimitStore.set(key, record);
  }

  record.requests++;
  record.tokens += (tokenCount || 0);

  if (rpmLimit > 0 && record.requests > rpmLimit) {
    return { limited: true, reason: `Rate limit exceeded: ${rpmLimit} requests per minute` };
  }
  if (tpmLimit > 0 && record.tokens > tpmLimit) {
    return { limited: true, reason: `Token limit exceeded: ${tpmLimit} tokens per minute` };
  }
  return { limited: false };
}

// 定时器生命周期放在本模块，保证 clearInterval 能改到同一份变量。
function stopMaintenanceTimers() {
  if (rateLimitCleanupTimer) clearInterval(rateLimitCleanupTimer);
  if (apiKeyCleanupTimer) clearInterval(apiKeyCleanupTimer);
  rateLimitCleanupTimer = null;
  apiKeyCleanupTimer = null;
}
function restartMaintenanceTimers() {
  startMaintenanceTimers();
  startApiKeyCleanupTimer();
}

module.exports = {
  rateLimitStore,
  rateLimitCleanupTimer,
  apiKeyCache,
  API_KEY_CACHE_TTL,
  apiKeyCleanupTimer,
  startApiKeyCleanupTimer,
  getCachedApiKey,
  setCachedApiKey,
  invalidateUserApiKeyCache,
  invalidateApiKeyCacheByKeyId,
  adjustBillingCost,
  effectiveRateLimit,
  checkRateLimit,
  stopMaintenanceTimers,
  startMaintenanceTimers: restartMaintenanceTimers,
};
