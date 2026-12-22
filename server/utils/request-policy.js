'use strict';

const { getBridgeCapability, Capability } = require('../protocol/capabilities');

const ERROR_CATEGORIES = Object.freeze({
  AUTHENTICATION: 'authentication',
  CAPABILITY: 'capability',
  CLIENT: 'client',
  RATE_LIMIT: 'rate_limit',
  TIMEOUT: 'timeout',
  UPSTREAM: 'upstream'
});

function normalizeFormat(format) {
  const value = String(format || 'openai').trim().toLowerCase() || 'openai';
  return value === 'google' ? 'gemini' : value;
}

function sanitizeAuthHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]{1,128}$/.test(String(name)) || value == null) continue;
    const text = String(value);
    if (/[\r\n]/.test(text)) continue;
    out[name] = text;
  }
  return out;
}

/** Return only headers required for provider authentication. */
function buildAuthHeaders(format, apiKey, provider = null) {
  const key = apiKey == null ? '' : String(apiKey);
  const normalized = normalizeFormat(format);
  if (!['openai', 'anthropic', 'responses', 'gemini'].includes(normalized)) {
    try {
      const entry = require('./provider-extension-registry').getFormat(normalized);
      if (entry && typeof entry.authHeaders === 'function') {
        return sanitizeAuthHeaders(entry.authHeaders(provider ? { ...provider, api_key: key } : { api_key: key }));
      }
    } catch (_) { /* 插件扩展未注册时按默认 Bearer 处理 */ }
  }
  switch (normalized) {
    case 'anthropic':
      return { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
    case 'gemini':
      return { 'x-goog-api-key': key };
    case 'openai':
    case 'responses':
    default:
      return { Authorization: `Bearer ${key}` };
  }
}

function getCapabilityPolicy(sourceFormat, targetFormat) {
  const source = normalizeFormat(sourceFormat);
  const target = normalizeFormat(targetFormat);
  const capability = getBridgeCapability(source, target);
  return Object.freeze({
    source,
    target,
    status: capability.status,
    supported: capability.status !== Capability.REJECT,
    degraded: capability.status === Capability.DEGRADE,
    reason: capability.reason || null
  });
}

function classifyRequestError({ status, code, format = 'openai', timeout = false, provider = null } = {}) {
  // 插件错误分类器：providers.error_classifier 或所有已注册 classifier 可覆盖分类
  try {
    const ext = require('./provider-extension-registry');
    const selected = provider ? ext.getForProvider('errorClassifiers', provider) : null;
    const classifiers = selected ? [selected] : ext.listForProvider('errorClassifiers', provider || {});
    for (const classifier of classifiers) {
      try {
        const custom = classifier.classify({ status, code, format, timeout, provider });
        if (custom && typeof custom === 'object' && custom.category) {
          return Object.freeze({
            category: String(custom.category),
            status: Number.isInteger(custom.status) ? custom.status : (Number.isInteger(status) ? status : 502),
            retryable: custom.retryable === true,
            type: String(custom.type || 'server_error'),
          });
        }
      } catch (_) { /* 单个插件分类失败忽略 */ }
    }
  } catch (_) { /* 注册表不可用 */ }
  const httpStatus = Number.isInteger(status) ? status : 502;
  const normalizedCode = String(code || '').toLowerCase();
  const isTimeout = timeout || normalizedCode === 'upstream_timeout' || normalizedCode === 'etimedout';
  let category = ERROR_CATEGORIES.UPSTREAM;
  if (httpStatus === 401 || httpStatus === 403 || /auth|credential|api.?key/.test(normalizedCode)) {
    category = ERROR_CATEGORIES.AUTHENTICATION;
  } else if (normalizedCode === 'unsupported_provider_format' || normalizedCode === 'unsupported_transform' || normalizedCode === 'gemini_not_supported') {
    category = ERROR_CATEGORIES.CAPABILITY;
  } else if (httpStatus === 400 || httpStatus === 404 || httpStatus === 422) {
    category = ERROR_CATEGORIES.CLIENT;
  } else if (httpStatus === 429 || /rate.?limit|quota/.test(normalizedCode)) {
    category = ERROR_CATEGORIES.RATE_LIMIT;
  } else if (isTimeout || httpStatus === 504) {
    category = ERROR_CATEGORIES.TIMEOUT;
  }

  const typeByFormat = normalizeFormat(format) === 'anthropic'
    ? { authentication: 'authentication_error', capability: 'api_error', client: 'invalid_request_error', rate_limit: 'rate_limit_error', timeout: 'timeout_error', upstream: 'api_error' }
    : { authentication: 'authentication_error', capability: 'server_error', client: 'invalid_request_error', rate_limit: 'rate_limit_error', timeout: 'timeout_error', upstream: 'server_error' };
  return Object.freeze({ category, status: httpStatus, retryable: category === ERROR_CATEGORIES.RATE_LIMIT || category === ERROR_CATEGORIES.TIMEOUT || (category === ERROR_CATEGORIES.UPSTREAM && httpStatus >= 500), type: typeByFormat[category] });
}

module.exports = { ERROR_CATEGORIES, normalizeFormat, buildAuthHeaders, getCapabilityPolicy, classifyRequestError };
