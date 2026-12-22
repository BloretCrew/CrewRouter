'use strict';

const WINDOW_MS = 60_000;
const buckets = new Map();
let rateLimitCleanupTimer = null;

function startRateLimitCleanupTimer() {
  if (rateLimitCleanupTimer) return;
  rateLimitCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (now - bucket.startedAt > 2 * WINDOW_MS) buckets.delete(key);
    }
  }, WINDOW_MS);
  rateLimitCleanupTimer.unref?.();
}

function stopRateLimitCleanupTimer() {
  if (rateLimitCleanupTimer) clearInterval(rateLimitCleanupTimer);
  rateLimitCleanupTimer = null;
}

startRateLimitCleanupTimer();

function positiveLimit(value) {
  const limit = Number(value);
  return Number.isFinite(limit) && limit > 0 ? limit : 0;
}

function stricterLimit(first, second) {
  return first && second ? Math.min(first, second) : first || second;
}

function addToBucket(key, amount, limit, now) {
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.startedAt > WINDOW_MS) {
    bucket = { startedAt: now, total: 0 };
    buckets.set(key, bucket);
  }
  bucket.total += amount;
  return bucket.total > limit;
}

function createModelRateLimitCheck(req, estimateTokens) {
  const { userId, userRateLimitRpm, userRateLimitTpm } = req.apiUser;
  const userRpm = stricterLimit(positiveLimit(userRateLimitRpm), positiveLimit(req.policyRateLimits?.rpm));
  const userTpm = stricterLimit(positiveLimit(userRateLimitTpm), positiveLimit(req.policyRateLimits?.tpm));
  let estimatedTokens;

  return (modelConfig, upstreamModel) => {
    const rpm = stricterLimit(positiveLimit(modelConfig.rate_limit_rpm), userRpm);
    const tpm = stricterLimit(positiveLimit(modelConfig.rate_limit_tpm), userTpm);
    if (!rpm && !tpm) return null;

    const now = Date.now();
    if (rpm && addToBucket(`rpm:${userId}:${upstreamModel}`, 1, rpm, now)) {
      return `Rate limit exceeded: ${rpm} requests per minute`;
    }
    if (tpm) {
      estimatedTokens ??= Math.ceil(estimateTokens());
      if (addToBucket(`tpm:${userId}:${upstreamModel}`, estimatedTokens, tpm, now)) {
        return `Token limit exceeded: ${tpm} tokens per minute`;
      }
    }
    return null;
  };
}

/**
 * 插件限流检查：无订阅者时返回 null（零开销）。
 * 钩子可返回 { blocked: true, reason, status, retryAfter } 或 { limit: { rpm, tpm } }。
 */
async function checkPluginRateLimit(req, modelConfig, upstreamModel) {
  const pluginHooks = require('../../plugins/hooks');
  if (!pluginHooks.hasSubscribers('rateLimit:check') || typeof pluginHooks.apply !== 'function') return null;
  try {
    const out = await pluginHooks.apply('rateLimit:check', {
      blocked: false,
      reason: '',
      status: 429,
    }, {
      userId: req?.apiUser?.userId ?? null,
      apiKeyId: req?.apiUser?.keyId ?? null,
      teamId: req?.apiUser?.teamId ?? null,
      model: modelConfig?.id || null,
      upstreamModel: upstreamModel || modelConfig?.upstream_model_id || null,
      provider: modelConfig?.provider || null,
      path: req?.path || '',
      ip: req?.ip || '',
      requestType: req?.body?.stream ? 'stream' : 'json',
    });
    if (out && out.blocked === true) {
      return {
        reason: String(out.reason || 'Rate limit exceeded by plugin').slice(0, 300),
        status: Number.isInteger(out.status) && out.status >= 400 && out.status <= 599 ? out.status : 429,
        retryAfter: Number.isFinite(Number(out.retryAfter)) ? Math.max(0, Math.floor(Number(out.retryAfter))) : null,
      };
    }
  } catch (error) {
    const { Logger } = { Logger: require('../../logger') };
    Logger.warn(`[rateLimit:check] 钩子异常: ${error.message}`);
  }
  return null;
}

module.exports = { createModelRateLimitCheck, checkPluginRateLimit, startRateLimitCleanupTimer, stopRateLimitCleanupTimer };
