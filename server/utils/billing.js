/**
 * Billing calculation utilities (倍率模式).
 *
 * 模型基础价格统一为 1.0（由 migration 设定），不再暴露给管理员。
 * 管理员仅需设置 倍率 (model_multiplier)。
 *
 * 计算公式:
 *   weighted_tokens = (未缓存输入 + 缓存输入 × 缓存倍率 + 输出 token) × 倍率
 *   points_cost     = weighted_tokens / 1,000,000
 *   1 积分 = 1,000,000 加权 Token
 *
 * 缓存命中折扣:
 *   - 每个模型通过 cache_multiplier 配置缓存输入权重 (默认 1.0，即与标准倍率一致、不打折)
 *   - 0 表示缓存输入免费；小于 1 表示打折
 */

const DEFAULT_CACHE_MULTIPLIER = 1.0;
const PER_MILLION = 1000000;
const FIXED_BILLING_UNITS = new Set(['call', 'second', '10k_chars', 'image']);
const DEFAULT_IMAGE_TOKEN_ESTIMATE = (() => {
  const configured = Number(process.env.CREWROUTER_IMAGE_TOKEN_ESTIMATE);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 1024;
})();
const { moneyToApiNumber, moneyToString } = require('./money');
const { observedTokenCount } = require('./usage-token-count');

/** 统计请求体中的图片块数量（仅用于上游未返回 image_tokens 时的计费兜底）。 */
function countImageBlocks(body) {
  if (!body || typeof body !== 'object') return 0;
  let count = 0;
  const seen = new Set();

  function visit(value, depth) {
    if (depth > 24 || value == null) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);

    if (value.type === 'image' || value.type === 'image_url' || value.type === 'input_image') {
      count += 1;
      return;
    }
    if (value.type === 'media' && /^image\//i.test(String(value.mimeType || ''))) {
      count += 1;
      return;
    }
    if (value.inlineData && /^image\//i.test(String(value.inlineData.mimeType || ''))) {
      count += 1;
      return;
    }
    if (value.fileData && /^image\//i.test(String(value.fileData.mimeType || ''))) {
      count += 1;
      return;
    }
    for (const item of Object.values(value)) visit(item, depth + 1);
  }

  visit(body, 0);
  return count;
}

function estimateImageTokens(body, perImage = DEFAULT_IMAGE_TOKEN_ESTIMATE) {
  const count = countImageBlocks(body);
  if (!count) return 0;
  const unit = Number.isFinite(Number(perImage)) && Number(perImage) > 0
    ? Math.floor(Number(perImage))
    : DEFAULT_IMAGE_TOKEN_ESTIMATE;
  return count * unit;
}

/**
 * 倍率为 0 表示不消耗积分（无限制）；缺失或非法值回退为 1。
 */
function normalizeModelMultiplier(value) {
  if (value === null || value === undefined || value === '') return 1.0;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 1.0;
}

/**
 * 缓存命中倍率：缓存输入 token 按 倍率 × 缓存倍率 计费。
 * 1 表示与标准倍率一致（默认，不打折），0 表示缓存免费；
 * 缺失或非法值回退为 DEFAULT_CACHE_MULTIPLIER (1.0)。
 */
function normalizeCacheMultiplier(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_CACHE_MULTIPLIER;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return DEFAULT_CACHE_MULTIPLIER;
  return Math.min(number, 1);
}

function positiveQuantity(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return null;
}

function collectText(value, seen = new Set(), depth = 0) {
  if (value == null || depth > 12) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(item => collectText(item, seen, depth + 1)).join('');
  }
  if (typeof value !== 'object' || seen.has(value)) return '';
  seen.add(value);
  if (typeof value.text === 'string') return value.text;
  if (typeof value.content === 'string') return value.content;
  if (Array.isArray(value.content)) return value.content.map(item => collectText(item, seen, depth + 1)).join('');
  if (Array.isArray(value.messages)) {
    return value.messages.map(item => collectText(item?.content ?? item, seen, depth + 1)).join('');
  }
  if (typeof value.input === 'string') return value.input;
  if (typeof value.prompt === 'string') return value.prompt;
  return '';
}

function fixedBillingQuantity(unit, tokenUsage = {}, requestBody = null) {
  const explicit = positiveQuantity(tokenUsage?.billingQuantity, tokenUsage?.quantity);
  if (explicit != null) return explicit;
  if (unit === 'call') return 1;
  if (unit === 'image') {
    return positiveQuantity(
      tokenUsage?.imageCount,
      requestBody?.n,
      requestBody?.num_images,
      requestBody?.image_count,
      requestBody?.samples,
    ) || 1;
  }
  if (unit === 'second') {
    return positiveQuantity(
      tokenUsage?.durationSeconds,
      tokenUsage?.duration_seconds,
      tokenUsage?.duration,
      tokenUsage?.seconds,
      requestBody?.duration,
      requestBody?.seconds,
      requestBody?.video_length,
      requestBody?.duration_seconds,
      requestBody?.parameters?.duration,
      requestBody?.parameters?.seconds,
      requestBody?.input?.duration,
      requestBody?.generation_config?.duration,
    ) || 1;
  }
  if (unit === '10k_chars') {
    const reported = positiveQuantity(tokenUsage?.characters, tokenUsage?.char_count, tokenUsage?.billed_characters);
    if (reported != null) return Math.max(1, Math.ceil(reported / 10000));
    const text = stringifyTextSource(requestBody);
    const chars = Array.from(text).length;
    return Math.max(1, Math.ceil(chars / 10000));
  }
  return 1;
}

function stringifyTextSource(requestBody) {
  if (!requestBody) return '';
  if (typeof requestBody === 'string') return requestBody;
  if (typeof requestBody !== 'object') return '';
  const candidates = [
    requestBody.input,
    requestBody.text,
    requestBody.prompt,
    requestBody.query,
    requestBody.messages,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length) return candidate;
    if (candidate && typeof candidate === 'object') {
      const text = collectText(candidate);
      if (text) return text;
    }
  }
  return '';
}

/**
 * Calculate weighted tokens and points cost for a single API request.
 *
 * @param {object} modelConfig - Model configuration from DB
 * @param {object} tokenUsage - Normalized token usage from normalizeUsageTokens
 * @param {object} [requestBody] - Original request body, used to estimate image tokens
 * @returns {object} { cost, weightedTokens, pointsCost, breakdown }
 */
function calculateCost(modelConfig, tokenUsage, requestBody) {
  const {
    promptTokens = 0,
    completionTokens = 0,
    cachedTokens = 0
  } = tokenUsage;
  const fixedUnit = String(modelConfig.fixed_billing_unit || '').trim().toLowerCase();
  const fixedPrice = Number(modelConfig.model_price);
  if (modelConfig.billing_mode === 'fixed' && FIXED_BILLING_UNITS.has(fixedUnit)
    && Number.isFinite(fixedPrice) && fixedPrice >= 0) {
    const quantity = fixedBillingQuantity(fixedUnit, tokenUsage, requestBody);
    const pointsCost = moneyToApiNumber(moneyToString(Math.max(fixedPrice * quantity, 0)));
    const weightedTokens = Math.round(pointsCost * PER_MILLION);
    const imageTokens = observedTokenCount(tokenUsage.imageTokens) ?? 0;
    return {
      cost: pointsCost,
      weightedTokens,
      pointsCost,
      imageTokens,
      equivalentRequests: quantity,
      breakdown: {
        pricingMode: 'fixed',
        fixedUnit,
        fixedPriceCny: fixedPrice,
        quantity,
        promptTokens,
        completionTokens,
        cachedTokens,
        imageTokens,
        weightedTokens,
        pointsCost,
        equivalentRequests: quantity,
        multiplier: 0,
        cacheMultiplier: 0,
        cacheHitRate: promptTokens > 0 ? (Math.min(cachedTokens, promptTokens) / promptTokens * 100).toFixed(1) : 0,
      },
    };
  }

  // 唯一倍率系数；0 表示无限制（不消耗积分）。供应商临时系数只在显式传入时生效。
  const baseMultiplier = normalizeModelMultiplier(modelConfig.model_multiplier);
  const rawProviderFactor = modelConfig.provider_multiplier_factor;
  const providerFactor = rawProviderFactor === undefined || rawProviderFactor === null || rawProviderFactor === ''
    ? 1
    : (Number.isFinite(Number(rawProviderFactor)) && Number(rawProviderFactor) >= 0 ? Number(rawProviderFactor) : 1);
  const multiplier = baseMultiplier * providerFactor;
  // 缓存命中倍率按模型配置，缺失回退 1.0（标准倍率，不打折）
  const cacheMultiplier = normalizeCacheMultiplier(modelConfig.cache_multiplier);

  // 计算输入 token（区分缓存命中和未命中）
  const cachedInputTokens = Math.min(cachedTokens, promptTokens);
  const uncachedInputTokens = promptTokens - cachedInputTokens;

  // image_ratio <= 0 视为未配置（保持旧的 1.0 行为）
  const configuredImageRatio = parseFloat(modelConfig.image_ratio);
  const imageRatio = Number.isFinite(configuredImageRatio) && configuredImageRatio > 0
    ? configuredImageRatio
    : 1.0;

  const inputImageTokens = observedTokenCount(tokenUsage.imageTokens)
    ?? (modelConfig.automatic_billing_rates_enabled === true ? 0 : estimateImageTokens(requestBody, modelConfig.image_token_estimate));
  // 图片 token 包含在 promptTokens 内，拆分后单独乘 image_ratio，避免重复计费。
  const imageTokens = Math.min(inputImageTokens, uncachedInputTokens);
  const nonImageInputTokens = uncachedInputTokens - imageTokens;

  // 加权 token = (非图片输入 + 图片输入 × image_ratio + 缓存输入 × 缓存倍率 + 输出) × 倍率
  const imageMultiplier = modelConfig.automatic_billing_rates_enabled === true ? 1.0 : imageRatio;
  const weightedTokens = Math.round(
    (nonImageInputTokens + imageTokens * imageMultiplier + cachedInputTokens * cacheMultiplier + completionTokens) * multiplier
  );
  const cacheWeight = uncachedInputTokens + cachedInputTokens * cacheMultiplier;
  const equivalentRequests = promptTokens > 0
    ? multiplier * cacheWeight / promptTokens
    : 0;

  // 1 积分 = 1,000,000 加权 token
  const pointsCost = moneyToApiNumber(moneyToString(Math.max(weightedTokens / PER_MILLION, 0)));

  return {
    cost: pointsCost,
    weightedTokens,
    pointsCost,
    imageTokens,
    equivalentRequests,
    breakdown: {
      promptTokens,
      completionTokens,
      cachedTokens: cachedInputTokens,
      uncachedInputTokens,
      nonImageInputTokens,
      imageTokens,
      imageRatio: imageMultiplier,
      weightedTokens,
      pointsCost,
      equivalentRequests,
      multiplier,
      baseMultiplier,
      providerMultiplierFactor: providerFactor,
      cacheMultiplier,
      cacheHitRate: promptTokens > 0 ? (cachedInputTokens / promptTokens * 100).toFixed(1) : 0
    }
  };
}

module.exports = {
  calculateCost,
  fixedBillingQuantity,
  normalizeModelMultiplier,
  normalizeCacheMultiplier,
  countImageBlocks,
  estimateImageTokens,
  DEFAULT_CACHE_MULTIPLIER,
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  FIXED_BILLING_UNITS
};
