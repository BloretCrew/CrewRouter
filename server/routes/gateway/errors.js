'use strict';

// 网关实现：buildApiErrorBody, omitOpenAIOnly, safeParseJson, isAnthropicApiPath, isGeminiApiPath

const Logger = require('../../logger');
const googleError = require('../../utils/google-error');

/**
 * 判断当前请求是否走 Anthropic Messages API 路径
 * （挂载在 /v1 或 /api 下时 path 为 /messages）
 */
function isAnthropicApiPath(req) {
  const p = (req.path || req.url || '').split('?')[0];
  return p === '/messages' || p.endsWith('/messages');
}

function isGeminiApiPath(req) {
  const base = String(req.baseUrl || '');
  const p = String(req.path || req.url || '').split('?')[0];
  if (base === '/v1beta' || base.endsWith('/v1beta')) return true;
  if (p === '/interactions' || p.startsWith('/interactions/')) return true;
  if (p.startsWith('/models/')) return true;
  return false;
}

/**
 * 按目标 API 格式构造标准错误响应体
 * OpenAI: { error: { type, message, code? } }
 * Anthropic: { type: "error", error: { type, message } }
 */
function buildApiErrorBody(req, type, message, extra = {}) {
  if (isGeminiApiPath(req)) {
    if (/invalid api key/i.test(String(message || '')) || type === 'invalid_api_key') {
      return googleError.googleErrorBody(400, 'API key not valid. Please pass a valid API key.', { reason: 'API_KEY_INVALID' });
    }
    const status = type === 'rate_limit_error' || type === 'insufficient_quota' || type === 'quota_exceeded' ? 429
      : (type === 'permission_error' || extra.code === 'key_disabled' ? 403
        : (type === 'authentication_error' ? 401
          : (type === 'not_found_error' ? 404 : 500)));
    return googleError.googleErrorBody(status, message, { reason: extra.code });
  }
  if (isAnthropicApiPath(req)) {
    // Anthropic 标准错误类型；非标准类型映射到最接近的官方类型
    const anthropicTypeMap = {
      upstream_error: 'api_error',
      server_error: 'api_error',
      quota_exceeded: 'rate_limit_error',
      insufficient_quota: 'rate_limit_error',
      key_disabled: 'authentication_error',
    };
    const mappedType = anthropicTypeMap[type] || type;
    return {
      type: 'error',
      error: { type: mappedType, message, ...(extra.code ? { } : {}), ...omitOpenAIOnly(extra) }
    };
  }
  // OpenAI 标准：无 upstream_error / quota_exceeded
  const openaiTypeMap = {
    upstream_error: 'server_error',
    quota_exceeded: 'insufficient_quota',
  };
  const mappedType = openaiTypeMap[type] || type;
  return {
    error: { type: mappedType, message, ...extra }
  };
}

function omitOpenAIOnly(extra) {
  // Anthropic error 对象不强制携带 code，但保留无害字段
  if (!extra || typeof extra !== 'object') return {};
  const { code, ...rest } = extra;
  return rest;
}

/** 安全解析 JSON 字符串，失败时返回 fallback */
function safeParseJson(str, fallback = {}) {
  if (str == null || str === '') return fallback;
  if (typeof str !== 'string') return str;
  try {
    return JSON.parse(str);
  } catch (e) {
    Logger.warn(`[safeParseJson] JSON 解析失败: ${e.message}, snippet=${String(str).slice(0, 120)}`);
    return fallback;
  }
}

module.exports = {
  isAnthropicApiPath,
  isGeminiApiPath,
  buildApiErrorBody,
  omitOpenAIOnly,
  safeParseJson,
};
