'use strict';

// 网关实现：rejectSuspendedApiUser, validateApiKey, isOpenCodeUpstream, openCodeSessionValue, buildUpstreamHeaders, OPENAI_MESSAGE_FIELDS, OPENAI_CONTENT_PART_FIELDS, sanitizeOpenAIMessages

const { filterResponsesLiteHeader, sendResponsesFailure } = require('../../utils/responses-compat');
const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { captureCallError: captureRawCallError, clientIp } = require('../../utils/error-records');
const { notifyUser, NOTIFICATION_TYPES } = require('../../utils/notifications');
const {
  clientMetaFromReq,
  isHarnessSource,
  normalizeRequestSource,
} = require('../../utils/request-source');
const { buildInjectedPrompt, openaiAppend, anthropicAppend, anthropicMessageAppend, responsesAppend } = require('../../utils/inject-prompt');
const { canConsumePoints } = require('../../utils/points-deduct');
const { suspensionState } = require('../../utils/policy/suspension');
const { recordSuspensionHit } = require('../../utils/policy/hit-recorder');
const { sha256Hex } = require('../../utils/key-hash');
const pluginHooks = require('../../plugins/hooks');
const { attachGatewayObserver } = require('./observer');
const { extractRequestIdentity } = require('../../utils/session-identity');
const crypto = require('crypto');

const { buildApiErrorBody, isAnthropicApiPath, isGeminiApiPath } = require('./errors');
const { getCachedApiKey, setCachedApiKey } = require('./api-key-cache');
const { ApiKeyLifecycleError, refreshApiUserModelAuthorization } = require('./model-queue');

// 插件 apikey:authenticated 钩子：在查库/缓存校验并得到 apiUser 后执行。
// 传入脱敏 key 前缀与用户/团队/模型元数据，可拒绝或附加只读属性到 apiUser.pluginAttributes。
async function applyApiKeyAuthenticated(req, apiUser, rawKey) {
  if (!pluginHooks.hasSubscribers('apikey:authenticated')) return { rejected: false };
  const keyPrefix = String(rawKey || '').slice(0, 12);
  const meta = {
    keyId: apiUser.keyId ?? null,
    keyPrefix,
    userId: apiUser.userId ?? null,
    teamId: apiUser.teamId ?? null,
    username: apiUser.username || null,
    isAdmin: apiUser.isAdmin === true,
    model: req.body?.model || req._requestedModel || null,
    requestType: isAnthropicApiPath(req) ? 'anthropic' : (req.path.includes('responses') ? 'responses' : (isGeminiApiPath(req) ? 'gemini' : 'openai')),
    path: req.path,
  };
  try {
    const out = await pluginHooks.apply('apikey:authenticated', { reject: false, reason: '', status: 403, attributes: {} }, meta);
    if (out && out.reject === true) {
      return { rejected: true, status: Number.isInteger(out.status) && out.status >= 400 && out.status <= 599 ? out.status : 403, reason: String(out.reason || 'request blocked by plugin').slice(0, 500) };
    }
    if (out && out.attributes && typeof out.attributes === 'object' && !Array.isArray(out.attributes)) {
      const attrs = {};
      for (const [key, value] of Object.entries(out.attributes)) {
        if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(key)) continue;
        if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) attrs[key] = typeof value === 'string' ? value.slice(0, 512) : value;
      }
      apiUser.pluginAttributes = attrs;
    }
  } catch (err) {
    Logger.warn(`[API密钥验证] apikey:authenticated 钩子异常: ${err.message}`);
  }
  return { rejected: false };
}

// 验证API密钥中间件（带缓存优化；按路径返回 OpenAI/Anthropic 标准错误形）
function rejectSuspendedApiUser(req, sendAuthError, apiUser, suspended) {
  const meta = clientMetaFromReq(req);
  recordSuspensionHit({
    actor: { userId: apiUser.userId, teamId: apiUser.teamId, keyId: apiUser.keyId },
    identity: { harness: meta.requestSource, userAgent: meta.userAgent, protocol: null, method: req.method, path: req.path },
    request: { model: req.body?.model || null },
    network: { ip: clientIp(req) },
    semantics: { type: null },
  }, {
    requestId: req._upstreamAttemptContext?.requestId || null,
    reason: 'member_suspended',
    until: suspended.until ? suspended.until.toISOString() : null,
  });
  return sendAuthError(403, 'permission_error', '账号已被团队管理员暂停', {
    code: 'member_suspended',
    suspended_until: suspended.until ? suspended.until.toISOString() : null,
    suspended_reason: suspended.reason || '',
  });
}

async function validateOAuthGateway(req, res, next, { row, user }, required) {
  const send = (status, type, message, extra) => res.status(status).json(buildApiErrorBody(req, type, message, extra));
  const apiUser = {
    userId: user.id, username: user.username, keyId: row.api_key_id ?? null, teamId: user.team_id,
    balance: user.balance, isAdmin: user.is_admin === true, teamRole: user.team_role || null,
    tags: user.tags || [], timezone: user.timezone,
    policyBypass: user.policy_bypass === true, policyBypassUntil: user.policy_bypass_until,
    userRateLimitRpm: user.rate_limit_rpm || 0, userRateLimitTpm: user.rate_limit_tpm || 0,
    oauthAuthorizationId: row.authorization_id, oauthClientId: row.client_id,
    fusionEnabled: false, swallowImages: false, crewrouterCommands: false,
    maskMode: 'inherit',
    userMaskingConfig: user.masking_config ?? null,
    signature: require('../../utils/api-signature').resolveSignatureConfig({ user }),
  };
  const suspended = suspensionState(user);
  if (suspended.suspended) return rejectSuspendedApiUser(req, send, apiUser, suspended);
  if (required === 'gateway:invoke') {
    if (!await canConsumePoints({ userId: apiUser.userId, teamId: apiUser.teamId, balance: apiUser.balance })) {
      return send(429, 'insufficient_quota', '配额已用尽且积分不足', { code: 'insufficient_quota' });
    }
    apiUser.injectPrompt = await buildInjectedPrompt(user.id, null).catch(() => null);
  }
  req.apiUser = apiUser;
  attachGatewayObserver(req, res);
  return next();
}

async function validateApiKey(req, res, next, boundKey = null) {
  let apiKey = req.headers['x-api-key'] || req.headers['x-goog-api-key'];
  // 支持 Authorization: Bearer xxx 格式
  if (!apiKey && req.headers.authorization) {
    const auth = req.headers.authorization;
    if (auth.startsWith('Bearer ')) {
      apiKey = auth.slice(7);
    }
  }
  // Gemini 客户端允许 ?key=；仅限 Gemini 路径，避免其它协议把密钥放进 URL。
  if (!apiKey && isGeminiApiPath(req) && typeof req.query?.key === 'string') {
    apiKey = req.query.key;
  }

  const sendAuthError = (status, type, message, extra = {}) => {
    Logger.warn(`[API密钥验证] 拒绝请求: status=${status}, type=${type}, path=${req.path}, anthropic=${isAnthropicApiPath(req)}, gemini=${isGeminiApiPath(req)}`);
    const gemini = isGeminiApiPath(req);
    const statusCode = gemini && /invalid api key/i.test(String(message || ''))
      ? 400
      : (gemini && type === 'key_disabled' ? 403 : status);
    return res.status(statusCode).json(buildApiErrorBody(req, type, message, extra));
  };

  if (!apiKey) {
    return sendAuthError(401, 'authentication_error', 'Missing API key');
  }

  // 插件 apikey:validate 钩子：可基于 IP/时段/自定义规则拒绝（不影响鉴权主流程）
  if (pluginHooks.hasSubscribers('apikey:validate')) {
    try {
      const v = await pluginHooks.apply('apikey:validate', { allow: true, reason: '', status: 403 }, {
        apiKey: String(apiKey),
        ip: req.ip || '',
        path: req.path,
        requestType: isAnthropicApiPath(req) ? 'anthropic' : (req.path.includes('responses') ? 'responses' : 'openai'),
      });
      if (v && v.allow === false) {
        return sendAuthError(v.status || 403, v.reasonType || 'invalid_request_error', v.reason || 'request blocked by plugin', { code: 'plugin_blocked' });
      }
    } catch (err) {
      Logger.warn(`[API密钥验证] apikey:validate 钩子异常: ${err.message}`);
    }
  }

  try {
    // 尝试从缓存获取验证结果
    const cached = boundKey ? null : getCachedApiKey(apiKey);
    if (cached) {
      // 缓存命中：直接使用缓存的数据，但仍需检查额度
      Logger.debug(`[API密钥验证] 缓存命中: user=${cached.username}`);
      const apiUser = { ...cached };

      let injectPrompt = null;
      try {
        injectPrompt = await buildInjectedPrompt(apiUser.userId, apiUser.keyId);
      } catch (err) {
        Logger.warn('[API密钥验证] 注入提示词查询失败:', err.message);
      }

      // Cached fields never substitute for current credential lifecycle state.
      await refreshApiUserModelAuthorization(apiUser);

      // 检查密钥是否被禁用
      if (apiUser.enabled === false) {
        return sendAuthError(403, 'authentication_error', 'API key is disabled. Enable it in your console to resume access.', { code: 'key_disabled' });
      }

      // 余额、成员关系与策略字段每次重新读取，不使用凭据缓存中的旧值。
      const membership = await pool.query(
        `SELECT u.team_id, u.balance, u.is_admin, u.tags, u.timezone, u.policy_bypass, u.policy_bypass_until,
                u.suspended_at, u.suspended_until, u.suspended_reason, u.suspended_scope,
                u.masking_config AS user_masking_config,
                ut.role AS team_role
           FROM users u
           LEFT JOIN user_teams ut ON ut.user_id = u.id AND ut.team_id = u.team_id
          WHERE u.id = $1 AND u.deleted_at IS NULL`,
        [apiUser.userId]
      );
      const member = membership.rows[0] || {};
      if (!membership.rows.length) {
        return sendAuthError(401, 'authentication_error', 'Account is disabled');
      }
      apiUser.teamId = member.team_id || null;
      apiUser.teamRole = member.team_role || null;
      apiUser.balance = member.balance || 0;
      apiUser.isAdmin = member.is_admin === true;
      apiUser.tags = Array.isArray(member.tags) ? member.tags : [];
      apiUser.timezone = member.timezone || null;
      apiUser.policyBypass = member.policy_bypass === true;
      apiUser.policyBypassUntil = member.policy_bypass_until || null;
      apiUser.userMaskingConfig = member.user_masking_config ?? null;
      const suspended = suspensionState(member);
      if (suspended.suspended) {
        return rejectSuspendedApiUser(req, sendAuthError, apiUser, suspended);
      }
      if (!await canConsumePoints(apiUser)) {
        notifyUser(apiUser.userId, NOTIFICATION_TYPES.QUOTA_INSUFFICIENT, '配额已用尽且积分不足，请及时充值或调整额度。', { source: 'api_key_validation' }).catch(() => {});
        return sendAuthError(429, 'insufficient_quota', '配额已用尽且积分不足', { code: 'insufficient_quota' });
      }

      // 异步更新 last_used_at（不阻塞请求）
      pool.query(
        'UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = $1',
        [apiUser.keyId]
      ).catch(err => Logger.warn('[API密钥验证] 更新 last_used_at 失败:', err.message));

      apiUser.permissions = Array.isArray(apiUser.permissions) ? apiUser.permissions : [];
      apiUser.injectPrompt = injectPrompt;
      const authenticated = await applyApiKeyAuthenticated(req, apiUser, apiKey);
      if (authenticated.rejected) {
        return sendAuthError(authenticated.status, 'permission_error', authenticated.reason, { code: 'plugin_blocked' });
      }
      req.apiUser = apiUser;
      attachGatewayObserver(req, res);
      return next();
    }

    // 缓存未命中：查询数据库
    Logger.debug(`[API密钥验证] 缓存未命中，查询数据库: key=${boundKey ? 'oauth-bound' : apiKey.slice(0, 8) + '...'}`);

    const result = await pool.query(
      `SELECT ak.*, u.id as user_id, u.username, u.balance, u.team_id,
              u.rate_limit_rpm as user_rate_limit_rpm, u.rate_limit_tpm as user_rate_limit_tpm,
              u.is_admin, u.tags, u.timezone, u.policy_bypass, u.policy_bypass_until,
              u.suspended_at, u.suspended_until, u.suspended_reason, u.suspended_scope,
              u.masking_config AS user_masking_config,
              ut.role AS team_role
       FROM api_keys ak
       JOIN users u ON ak.user_id = u.id
       LEFT JOIN user_teams ut ON ut.user_id = u.id AND ut.team_id = u.team_id
       WHERE u.deleted_at IS NULL AND ${boundKey ? 'ak.id = $1 AND ak.user_id = $2' : 'ak.key_value = $1 OR ak.key_hash = $2'}`,
      boundKey ? [boundKey.keyId, boundKey.userId] : [apiKey, sha256Hex(apiKey)]
    );

    if (result.rows.length === 0) {
      return sendAuthError(401, 'authentication_error', 'Invalid API key');
    }

    const keyData = result.rows[0];

    if (keyData.expires_at != null && (!Number.isFinite(new Date(keyData.expires_at).getTime())
        || new Date(keyData.expires_at).getTime() <= Date.now())) {
      return sendAuthError(401, 'authentication_error', 'API key has expired');
    }

    if (keyData.enabled === false) {
      return sendAuthError(403, 'authentication_error', 'API key is disabled. Enable it in your console to resume access.', { code: 'key_disabled' });
    }

    const suspended = suspensionState(keyData);
    if (suspended.suspended) {
      return rejectSuspendedApiUser(req, sendAuthError, {
        userId: keyData.user_id,
        teamId: keyData.team_id,
        keyId: keyData.id,
      }, suspended);
    }

    if (!await canConsumePoints({ userId: keyData.user_id, teamId: keyData.team_id, balance: keyData.balance })) {
      notifyUser(keyData.user_id, NOTIFICATION_TYPES.QUOTA_INSUFFICIENT, '配额已用尽且积分不足，请及时充值或调整额度。', { source: 'api_key_validation' }).catch(() => {});
      return sendAuthError(429, 'insufficient_quota', '配额已用尽且积分不足', { code: 'insufficient_quota' });
    }

    // 构建用户信息对象
    const apiUser = {
      userId: keyData.user_id,
      username: keyData.username,
      keyId: keyData.id,
      teamId: keyData.team_id,
      balance: keyData.balance,
      userRateLimitRpm: keyData.user_rate_limit_rpm || 0,
      userRateLimitTpm: keyData.user_rate_limit_tpm || 0,
      isAdmin: keyData.is_admin === true,
      teamRole: keyData.team_role || null,
      tags: Array.isArray(keyData.tags) ? keyData.tags : [],
      timezone: keyData.timezone || null,
      policyBypass: keyData.policy_bypass === true,
      policyBypassUntil: keyData.policy_bypass_until || null,
      keyCreatedAt: keyData.created_at || null,
      keyShared: false,
      customModelName: keyData.custom_model_name || 'claude-fable-5',
      fusionEnabled: keyData.fusion_enabled !== false,
      fusionSynthesisPromptEnabled: keyData.fusion_synthesis_prompt_enabled !== false,
      quotaWarningEnabled: keyData.quota_warning_enabled === true,
      keyName: keyData.name || '',
      enabled: keyData.enabled !== false,
      permissions: Array.isArray(keyData.permissions) ? keyData.permissions : [],
      // 吞图：默认禁用；启用后客户端图片不转发给上游
      swallowImages: keyData.swallow_images === true,
      // 隐私脱敏单 Key 覆盖：inherit（默认）/ on / off
      maskMode: keyData.mask_mode === 'on' || keyData.mask_mode === 'off' ? keyData.mask_mode : 'inherit',
      // 用户个人隐私脱敏设置（null = 跟随管理员全局设置）
      userMaskingConfig: keyData.user_masking_config ?? null,
      crewrouterCommands: keyData.crewrouter_commands === true
    };

    let injectPrompt = null;
    try {
      injectPrompt = await buildInjectedPrompt(keyData.user_id, keyData.id);
    } catch (err) {
      Logger.warn('[API密钥验证] 注入提示词查询失败:', err.message);
    }

    const cacheEntry = boundKey ? null : { ...apiUser };
    await refreshApiUserModelAuthorization(apiUser);
    if (boundKey?.clientId === 'crewrouter-internal') apiUser.internalModelOverride = true;
    // Do not repopulate the cache until the current lifecycle check succeeds.
    if (cacheEntry) setCachedApiKey(apiKey, cacheEntry);
    pool.query(
      'UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = $1',
      [keyData.id]
    ).catch(err => Logger.warn('[API密钥验证] 更新 last_used_at 失败:', err.message));
    apiUser.injectPrompt = injectPrompt;
    const authenticated = await applyApiKeyAuthenticated(req, apiUser, apiKey);
    if (authenticated.rejected) {
      return sendAuthError(authenticated.status, 'permission_error', authenticated.reason, { code: 'plugin_blocked' });
    }
    req.apiUser = apiUser;
    attachGatewayObserver(req, res);
    next();
  } catch (error) {
    if (error instanceof ApiKeyLifecycleError) {
      return sendAuthError(error.status, error.type, error.message, error.extra);
    }
    Logger.error('[API密钥验证] 错误:', error);
    res.status(500).json(buildApiErrorBody(req, 'server_error', 'Internal server error'));
  }
}

/**
 * 根据供应商配置构建上游请求头
 * @param {object} provider - 供应商配置（含 content_type_mode / forward_headers）
 * @param {object} req - Express 请求对象
 * @param {object} baseHeaders - 必须的基础头（auth、anthropic-version 等）
 * @returns {object} 最终的请求头
 */
function isOpenCodeUpstream(provider) {
  try {
    const host = new URL(String(provider?.base_url || '')).hostname;
    return /(^|\.)opencode\.ai$/i.test(host);
  } catch {
    return false;
  }
}

/**
 * OpenCode Zen / Go 要求 x-opencode-session 用于把同一会话固定到同一后端。
 * 官方客户端会自带；第三方客户端（如 Grok Build）没有该头，上游会直接
 * 返回 400 MissingSessionID。缺失时补一个稳定值：优先复用会话身份，
 * 其次按 API Key 固定，保证同一会话的缓存亲和性。
 */
function openCodeSessionValue(req) {
  try {
    const identity = extractRequestIdentity(req);
    if (identity?.logicalSessionKey) return identity.logicalSessionKey;
  } catch { /* 身份解析失败时回退到密钥维度 */ }
  const seed = req?.apiUser?.keyId != null
    ? `key:${req.apiUser.keyId}`
    : req?.apiUser?.userId != null
      ? `user:${req.apiUser.userId}`
      : crypto.randomUUID();
  return `cr-${crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 32)}`;
}

// OpenAI Chat Completions 标准消息/内容块字段；严格校验的上游（OpenCode Go）
// 会拒绝任何额外字段（isMeta、model_id 等），转发前按白名单裁剪。
const OPENAI_MESSAGE_FIELDS = new Set([
  'role', 'content', 'name', 'tool_calls', 'tool_call_id', 'function_call', 'refusal',
]);

const OPENAI_CONTENT_PART_FIELDS = new Set([
  'type', 'text', 'image_url', 'input_audio', 'file', 'refusal',
]);

function sanitizeOpenAIMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    const clean = {};
    for (const [key, value] of Object.entries(message)) {
      if (OPENAI_MESSAGE_FIELDS.has(key)) clean[key] = value;
    }
    if (Array.isArray(clean.content)) {
      clean.content = clean.content.map((part) => {
        if (!part || typeof part !== 'object' || Array.isArray(part)) return part;
        const cleaned = {};
        for (const [key, value] of Object.entries(part)) {
          if (OPENAI_CONTENT_PART_FIELDS.has(key)) cleaned[key] = value;
        }
        return cleaned;
      });
    }
    return clean;
  });
}

function buildUpstreamHeaders(provider, req, baseHeaders, targetProtocol = provider.format) {
  const headers = { ...baseHeaders };

  // Content-Type 策略
  if (provider.content_type_mode === 'passthrough') {
    const ct = req.headers['content-type'];
    if (ct) headers['Content-Type'] = ct;
  }
  // 否则保持 baseHeaders 中的 'application/json'

  // 请求头转发策略
  if (provider.forward_headers !== false) {
    // 永不转发的敏感/传输层头
    const denied = new Set([
      'authorization', 'x-api-key', 'x-goog-api-key', 'api-key', 'proxy-authorization',
      'host', 'cookie', 'set-cookie', 'origin', 'referer',
      'content-type', 'content-length', 'transfer-encoding',
      'connection', 'upgrade', 'keep-alive', 'expect',
      'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip', 'x-forwarded-host',
      'cf-connecting-ip', 'cf-ray', 'cf-worker', 'cdn-loop',
      // 出站统一由 axios 协商（gzip/deflate/br）并解压；透传客户端的
      // accept-encoding 会让上游返回 axios 无法解码的编码（如 zstd），
      // 导致 SSE 流读到的全是压缩字节、永远等不到 [DONE]。
      'accept-encoding',
    ]);
    for (const [key, val] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (!denied.has(lower) && val && headers[lower] === undefined) {
        headers[lower] = Array.isArray(val) ? val.join(', ') : val;
      }
    }
  }

  // 协议级 Anthropic 头必须透传（含 anthropic-beta 新能力值），与 forward_headers 开关无关；
  // 基础头（如 anthropic-version、Authorization）已存在时不覆盖。
  if (targetProtocol === 'anthropic') {
    for (const [key, val] of Object.entries(req.headers || {})) {
      const lower = key.toLowerCase();
      if (!lower.startsWith('anthropic-') || !val || headers[lower] !== undefined) continue;
      headers[lower] = Array.isArray(val) ? val.join(', ') : val;
    }
  }

  // OpenCode Zen / Go：缺少会话路由头时补齐，否则上游直接 400
  if (isOpenCodeUpstream(provider) && !headers['x-opencode-session']) {
    headers['x-opencode-session'] = openCodeSessionValue(req);
  }

  // 供应商级静态 User-Agent 覆盖（插件仍可在 beforeUpstream 钩子中动态改写）
  if (provider.request_user_agent && String(provider.request_user_agent).trim()) {
    headers['user-agent'] = String(provider.request_user_agent).trim();
  }

  return filterResponsesLiteHeader(headers, targetProtocol);
}

module.exports = {
  rejectSuspendedApiUser,
  applyApiKeyAuthenticated,
  validateApiKey,
  validateOAuthGateway,
  isOpenCodeUpstream,
  openCodeSessionValue,
  OPENAI_MESSAGE_FIELDS,
  OPENAI_CONTENT_PART_FIELDS,
  sanitizeOpenAIMessages,
  buildUpstreamHeaders,
};
