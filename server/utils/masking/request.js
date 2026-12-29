'use strict';

// 网关请求侧的脱敏入口：在请求进入上游转发之前，按全局配置与单 Key 覆盖（mask_mode）
// 对 req.body 做脱敏，并给 res 装上响应侧占位符还原。
//
// 语义：
// - 脱敏未开启：什么都不做，零开销。
// - 开启且正常：敏感值替换为占位符；命中 block 规则返回 400 且不回显原值；
//   warn 规则原样发出但计数。
// - 开启但执行失败：fail-closed，返回 503，请求绝不按原文发出。

const Logger = require('../../logger');
const { getMaskingConfig, parseUserConfig } = require('./config');
const { buildOptions, maskJsonValue, resolveEffective } = require('./mask');
const { installResponseRestore } = require('./stream');

class MaskingFailure extends Error {
  constructor(message, status = 503, code = 'masking_failed') {
    super(message);
    this.name = 'MaskingFailure';
    this.status = status;
    this.code = code;
  }
}

function formatBlockedMessage(blocked) {
  const size = blocked.len === 1 ? '1 character' : `${blocked.len} characters`;
  const detail = blocked.head ? `${blocked.kind}, starts with "${blocked.head}", ${size}` : `${blocked.kind}, ${size}`;
  return `Request blocked by privacy masking: detected ${detail}.`;
}

function formatFailureMessage() {
  return 'Privacy masking could not process this request. Check the masking configuration or try again later.';
}

// loadEffectiveMasking 组合「用户个人设置 / 管理员全局设置」与单 Key 覆盖（mask_mode）。
// 用户保存过个人设置（apiUser.userMaskingConfig 非空）时以个人设置为准，否则跟随全局设置；
// 单 Key 的 on/off 优先级最高。返回 { enabled, config }；读取配置失败且启用状态无法确认时抛出 MaskingFailure。
async function loadEffectiveMasking(apiUser, { getConfig = getMaskingConfig } = {}) {
  const mode = apiUser?.maskMode || 'inherit';
  const { config: globalConfig } = await getConfig();
  let baseConfig = globalConfig;
  const rawUserConfig = apiUser?.userMaskingConfig ?? apiUser?.maskingConfig;
  if (rawUserConfig != null && rawUserConfig !== '') {
    baseConfig = parseUserConfig(rawUserConfig);
  }
  return resolveEffective(baseConfig, mode);
}

// applyRequestMasking(req, res) 返回 { applied: boolean }。
// 出错时它负责写错误响应并返回 { handled: true }。
async function applyRequestMasking(req, res) {
  const maskedStartedAt = Date.now();
  let effective;
  try {
    effective = await loadEffectiveMasking(req.apiUser);
  } catch (error) {
    if (error instanceof MaskingFailure) throw error;
    // 读取配置失败：无法确认是否开启，按 fail-closed 处理，绝不按原文发出
    Logger.error('[隐私脱敏] 读取生效配置失败:', error.message);
    throw new MaskingFailure(formatFailureMessage(), 503, 'masking_unavailable');
  }
  if (!effective.enabled) {
    return { enabled: false };
  }
  const config = effective.config;
  const options = buildOptions({
    enabled: true,
    secrets: config.secrets !== false,
    personal: config.personal === true,
    kinds: config.kinds,
    words: config.words,
    wordsAnyCase: config.wordsAnyCase,
    wordsWhole: config.wordsWhole,
    rules: config.rules,
    actions: config.actions,
    allow: config.allow,
  });
  const stats = { put: {}, unresolved: 0 };
  const ctx = { hits: [], blocked: null, remember: true };
  try {
    if (req.body !== undefined && req.body !== null) {
      req.body = maskJsonValue(req.body, options, ctx);
    }
  } catch (error) {
    Logger.error('[隐私脱敏] 请求体脱敏失败:', error.message);
    throw new MaskingFailure(formatFailureMessage(), 503, 'masking_failed');
  }
  if (ctx.blocked) {
    const message = formatBlockedMessage(ctx.blocked);
    Logger.warn(`[隐私脱敏] 已拦截请求: user=${req.apiUser?.userId || '-'}, kind=${ctx.blocked.kind}, len=${ctx.blocked.len}`);
    throw new MaskingFailure(message, 400, 'masking_blocked');
  }
  const hits = ctx.hits || [];
  req._masking = {
    enabled: true,
    config,
    hits,
    stats,
    maskedCount: hits.filter((h) => h.action !== 'warn').length,
    warnCount: hits.filter((h) => h.action === 'warn').length,
  };
  req._masking.durationMs = Date.now() - maskedStartedAt;
  if (!res._maskingRestoreInstalled) {
    installResponseRestore(res, stats);
  }
  if (hits.length > 0) {
    Logger.info(`[隐私脱敏] 已脱敏请求: user=${req.apiUser?.userId || '-'}, hits=${hits.length}, warn=${req._masking.warnCount}`);
  }
  return { enabled: true, hits };
}

// maskFailureResponse 按协议返回一致的脱敏错误体。
function maskFailureResponse(res, dialect, error) {
  const status = error.status || 503;
  const message = error.message;
  const bodyFor = () => {
    if (dialect === 'gemini') {
      const googleError = require('../../utils/google-error');
      return googleError.googleErrorBody(status, message, { reason: status === 400 ? 'INVALID_ARGUMENT' : 'UNAVAILABLE' });
    }
    if (dialect === 'interactions') {
      return { error: { code: status === 400 ? 'invalid_request' : 'service_unavailable', message } };
    }
    if (dialect === 'anthropic') {
      return { type: 'error', error: { type: status === 400 ? 'invalid_request_error' : 'api_error', message } };
    }
    return { error: { message, type: status === 400 ? 'invalid_request_error' : 'server_error', code: error.code || 'masking_failed' } };
  };
  if (res.headersSent) {
    try { res.end(); } catch { /* ignore */ }
    return;
  }
  res.status(status).json(bodyFor());
}

// applyMaskingOrRespond 供网关入口调用：处理失败时按协议写出 400/503 并返回 false。
async function applyMaskingOrRespond(req, res, dialect) {
  try {
    await applyRequestMasking(req, res);
    return true;
  } catch (error) {
    if (!(error instanceof MaskingFailure)) {
      Logger.error('[隐私脱敏] 未预期错误:', error?.message || error);
      maskFailureResponse(res, dialect, new MaskingFailure(formatFailureMessage(), 503, 'masking_failed'));
      return false;
    }
    maskFailureResponse(res, dialect, error);
    return false;
  }
}

// maskingMeta 生成写入 usage_records.plugin_meta 的脱敏摘要（不含原值，仅类型/首字符/长度/次数）。
function maskingMeta(req) {
  const m = req?._masking;
  if (!m || !m.enabled) return null;
  const counts = {};
  for (const hit of m.hits || []) {
    if (!counts[hit.kind]) counts[hit.kind] = { masked: 0, warn: 0, block: 0, len: hit.len, head: hit.head };
    if (hit.action === 'warn') counts[hit.kind].warn += 1;
    else if (hit.action === 'block') counts[hit.kind].block += 1;
    else counts[hit.kind].masked += 1;
  }
  return {
    enabled: true,
    masked: m.maskedCount || 0,
    warn: m.warnCount || 0,
    kinds: counts,
    restored: Object.values(m.stats?.put || {}).reduce((a, b) => a + b, 0),
    unresolved: m.stats?.unresolved || 0,
  };
}

module.exports = {
  MaskingFailure,
  loadEffectiveMasking,
  applyRequestMasking,
  applyMaskingOrRespond,
  maskFailureResponse,
  maskingMeta,
  formatBlockedMessage,
};
