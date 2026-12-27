'use strict';

const crypto = require('node:crypto');
const https = require('node:https');

const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
const MAX_TOKEN_LENGTH = 16_384;
const MAX_JWKS_AGE_MS = 60 * 60 * 1000;
const CLOCK_SKEW_SEC = 60;
const MAX_TOKEN_TTL_SEC = 10 * 60;
const SUPPORTED_EVENT_NAMES = new Set(['push', 'workflow_dispatch', 'schedule', 'issue_comment']);
const FORBIDDEN_EVENT_NAMES = new Set(['pull_request', 'pull_request_target']);

let jwksCache;

function decodeSegment(segment) {
  if (typeof segment !== 'string' || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const bytes = Buffer.from(segment, 'base64url');
    if (!bytes.length || bytes.toString('base64url') !== segment) return null;
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

function verifyJwt(token, jwks, options = {}) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return { error: 'invalid_token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { error: 'invalid_token' };
  const header = decodeSegment(parts[0]);
  const claims = decodeSegment(parts[1]);
  if (!header || !claims || header.alg !== 'RS256' || typeof header.kid !== 'string') return { error: 'invalid_token' };
  const key = jwks?.keys?.find(item => item.kid === header.kid && item.kty === 'RSA' && (!item.use || item.use === 'sig') && (!item.alg || item.alg === 'RS256'));
  if (!key) return { error: 'unknown_key' };
  const publicKey = crypto.createPublicKey({ key, format: 'jwk' });
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  if (!/^[A-Za-z0-9_-]+$/.test(parts[2])) return { error: 'invalid_token' };
  const signature = Buffer.from(parts[2], 'base64url');
  if (!signature.length || signature.toString('base64url') !== parts[2] || !crypto.verify('RSA-SHA256', signingInput, publicKey, signature)) return { error: 'invalid_signature' };

  const now = Math.floor((options.now ?? Date.now()) / 1000);
  if (claims.iss !== ISSUER || claims.aud !== options.audience) return { error: 'invalid_claims' };
  if (!Number.isFinite(claims.iat) || !Number.isFinite(claims.exp) || claims.exp <= now - CLOCK_SKEW_SEC || claims.iat > now + CLOCK_SKEW_SEC || claims.exp <= claims.iat || claims.exp - claims.iat > MAX_TOKEN_TTL_SEC) return { error: 'invalid_time' };
  if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + CLOCK_SKEW_SEC)) return { error: 'invalid_time' };
  if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.jti !== 'string' || !claims.jti) return { error: 'invalid_subject' };
  const repository = claims.repository;
  const ref = claims.ref;
  const workflow = claims.workflow_ref;
  const allowedRepositories = options.allowedRepositories || [];
  const allowedRefs = options.allowedRefs || [];
  const allowedWorkflows = options.allowedWorkflows || [];
  const allowedSubjects = options.allowedSubjects || [];
  // 空列表表示该维度不限制（用于按 Key 维度仅限制仓库的模式）；getTrustPolicy 仍要求管理端白名单非空。
  if ((allowedRepositories.length && !allowedRepositories.includes(repository))
    || (allowedRefs.length && !allowedRefs.includes(ref))
    || (allowedWorkflows.length && !allowedWorkflows.includes(workflow))
    || (allowedSubjects.length && !allowedSubjects.includes(claims.sub))) return { error: 'trust_policy_denied' };
  const allowedEvents = Array.isArray(options.allowedEventNames) && options.allowedEventNames.length
    ? options.allowedEventNames
    : (typeof options.eventName === 'string' && options.eventName ? [options.eventName] : []);
  if (!allowedEvents.includes(claims.event_name) || FORBIDDEN_EVENT_NAMES.has(claims.event_name)) return { error: 'untrusted_event' };
  return { claims };
}

function requestJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.hostname !== 'token.actions.githubusercontent.com') return reject(new Error('OIDC JWKS origin rejected'));
    const req = https.request(target, { method: 'GET', headers: { accept: 'application/json' }, timeout: options.timeout || 3000 }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        data += chunk;
        if (data.length > 65_536) req.destroy(new Error('OIDC JWKS response too large'));
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('OIDC JWKS unavailable'));
        try { resolve(JSON.parse(data)); } catch { reject(new Error('OIDC JWKS response invalid')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('OIDC JWKS timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function getJwks(now = Date.now()) {
  if (jwksCache && jwksCache.expiresAt > now) return jwksCache.value;
  const value = await requestJson(JWKS_URL);
  if (!value || !Array.isArray(value.keys) || value.keys.length === 0) throw new Error('OIDC JWKS has no keys');
  jwksCache = { value, expiresAt: now + MAX_JWKS_AGE_MS };
  return value;
}

async function verifyGitHubActionsToken(token, options = {}) {
  let jwks = await getJwks(options.now ?? Date.now());
  let result;
  try { result = verifyJwt(token, jwks, options); } catch { return { error: 'invalid_token' }; }
  if (result.error === 'unknown_key') {
    jwksCache = null;
    jwks = await getJwks(options.now ?? Date.now());
    try { result = verifyJwt(token, jwks, options); } catch { return { error: 'invalid_token' }; }
  }
  return result;
}

function getTrustPolicy(config) {
  const auth = config?.githubActionsOidc;
  if (!auth || auth.enabled !== true) return null;
  const allowedRepositories = cleanList(auth.repositories);
  const allowedRefs = cleanList(auth.refs);
  const allowedWorkflows = cleanList(auth.workflows);
  const allowedSubjects = cleanList(auth.subjects);
  const eventNames = normalizeEventNames(auth);
  if (!Number.isSafeInteger(Number(auth.userId)) || Number(auth.userId) < 1) return null;
  if (!eventNames.length || !eventNames.every(name => SUPPORTED_EVENT_NAMES.has(name))) return null;
  if (!allowedRepositories.length || !allowedRefs.length || !allowedWorkflows.length || !allowedSubjects.length) return null;
  if (allowedRepositories.some(value => !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value))) return null;
  if (allowedSubjects.some(value => value.includes('*'))) return null;
  const configuredAudience = typeof auth.audience === 'string' && auth.audience.trim() ? auth.audience.trim() : '';
  if (!configuredAudience) return null;
  let publicOrigin;
  try { publicOrigin = new URL(config.app?.publicOrigin || ''); } catch { return null; }
  if (publicOrigin.protocol !== 'https:' || publicOrigin.username || publicOrigin.password || publicOrigin.pathname !== '/' || publicOrigin.search || publicOrigin.hash) return null;
  if (configuredAudience !== `${publicOrigin.origin}/oauth/github-actions`) return null;
  return { ...auth, userId: Number(auth.userId), eventName: eventNames[0], eventNames, allowedEventNames: eventNames, allowedRepositories, allowedRefs, allowedWorkflows, allowedSubjects, audience: configuredAudience };
}

function resetCacheForTests() {
  jwksCache = null;
}

function normalizeEventNames(auth) {
  const eventSource = auth?.eventNames !== undefined ? auth.eventNames : auth?.eventName;
  const rawEvents = Array.isArray(eventSource)
    ? eventSource
    : (typeof eventSource === 'string' ? eventSource.split(/[\n,]+/) : []);
  return [...new Set(rawEvents.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean))];
}

function cleanList(value) {
  const items = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(/[\n,]+/) : []);
  return [...new Set(items.filter(item => typeof item === 'string').map(item => item.trim()).filter(item => item && item.length <= 256))];
}

function resolveEffectiveTrustPolicy(config, storedRaw) {
  if (storedRaw && typeof storedRaw === 'object' && !Array.isArray(storedRaw)) {
    return getTrustPolicy({ ...config, githubActionsOidc: storedRaw });
  }
  return getTrustPolicy(config);
}

async function getEffectiveTrustPolicy(config, readOverride) {
  if (typeof readOverride !== 'function') return getTrustPolicy(config);
  try {
    const stored = await readOverride();
    return resolveEffectiveTrustPolicy(config, stored);
  } catch {
    return getTrustPolicy(config);
  }
}

/**
 * Validate and normalize admin-supplied GitHub Actions OIDC settings for
 * persistence in the `settings` table. Returns `{ value }` or `{ error }`.
 */
function buildValidatedPolicyConfig(input, publicOrigin) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const enabled = body.enabled === true;

  let audience = '';
  const rawOrigin = typeof publicOrigin === 'string' ? publicOrigin.trim() : '';
  if (rawOrigin) {
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password
        && (parsed.pathname === '/' || parsed.pathname === '') && !parsed.search && !parsed.hash) {
        audience = `${parsed.origin}/oauth/github-actions`;
      }
    } catch { /* fall through to validation below */ }
  }
  if (enabled && !audience) {
    return { error: '启用前需要先在服务端配置 HTTPS 公网地址 app.publicOrigin（或环境变量 CR_APP_PUBLIC_ORIGIN），系统会自动使用 <publicOrigin>/oauth/github-actions 作为 audience' };
  }
  if (body.audience && String(body.audience).trim() && audience && String(body.audience).trim() !== audience) {
    return { error: `audience 必须等于 ${audience}（当前 publicOrigin 对应的地址）` };
  }

  const userIdNum = Number(body.userId);
  const hasUserId = Number.isSafeInteger(userIdNum) && userIdNum >= 1;
  if (enabled && !hasUserId) {
    return { error: '启用时必须填写有效的用户 ID（大于 0 的整数），该用户的 API Key 将承载模型额度与权限' };
  }

  const eventNames = cleanList(body.eventNames !== undefined ? body.eventNames : body.eventName);
  const unsupported = eventNames.filter(name => !SUPPORTED_EVENT_NAMES.has(name));
  if (unsupported.length) {
    return { error: `不支持的事件名：${unsupported.join('、')}（仅支持 push、workflow_dispatch、schedule、issue_comment）` };
  }
  const finalEventNames = eventNames.length ? eventNames : ['issue_comment'];
  if (enabled && !eventNames.length) {
    return { error: '启用时至少需要勾选一种允许的事件（评论触发请选择 issue_comment）' };
  }

  const listSpecs = [
    ['repositories', '仓库列表 repositories', value => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value), '格式应为 owner/repo'],
    ['refs', '引用列表 refs', () => true, ''],
    ['workflows', '工作流列表 workflows', value => value.includes('/.github/workflows/') && value.includes('@'), '需包含 .github/workflows/ 并带 @ref 后缀（如 owner/repo/.github/workflows/blora.yml@refs/heads/main）'],
    ['subjects', 'subjects 列表', () => true, ''],
  ];
  const lists = {};
  for (const [key, label, validator, hint] of listSpecs) {
    const items = cleanList(body[key]);
    const rawItems = Array.isArray(body[key]) ? body[key].map(v => String(v).trim()).filter(Boolean) : (typeof body[key] === 'string' ? body[key].split(/[\n,]+/).map(v => v.trim()).filter(Boolean) : []);
    if (rawItems.some(value => value.includes('*'))) {
      return { error: `${label}不支持 * 或通配符，请逐行填写精确值` };
    }
    if (enabled) {
      if (!items.length) {
        return { error: `启用时 ${label} 不能为空` };
      }
      const invalid = items.find(value => !validator(value));
      if (invalid) {
        return { error: `${label}中的「${invalid}」格式无效${hint ? '：' + hint : ''}` };
      }
    }
    lists[key] = items;
  }

  const value = {
    enabled,
    userId: hasUserId ? userIdNum : null,
    eventName: finalEventNames[0],
    eventNames: finalEventNames,
    audience,
    repositories: lists.repositories,
    refs: lists.refs,
    workflows: lists.workflows,
    subjects: lists.subjects,
  };
  if (body.rateLimit !== undefined && body.rateLimit !== null && String(body.rateLimit).trim() !== '') {
    const rateLimit = Number(body.rateLimit);
    if (!Number.isSafeInteger(rateLimit) || rateLimit < 1 || rateLimit > 10_000) {
      return { error: '每仓库限流 rateLimit 必须是 1 到 10000 之间的整数' };
    }
    value.rateLimit = rateLimit;
  }
  return { value };
}

/**
 * 校验用户在某把 API Key 上配置的 GitHub Actions OIDC 绑定。
 * repositories 为空数组表示允许任意仓库（仍受支持事件与 JWT 签名校验约束）。
 */
function validateKeyBinding(input = {}) {
  const enabled = input.enabled === true;
  const repositories = cleanList(input.repositories);
  if (repositories.length > 20) return { error: '最多可填写 20 个 GitHub 仓库' };
  const invalid = repositories.find(value => value.length > 140 || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value));
  if (invalid) return { error: `GitHub 仓库「${invalid}」格式无效，请填写 owner/repo（如 octocat/hello-world）` };
  return { value: { enabled, repositories } };
}

module.exports = {
  ISSUER,
  validateKeyBinding,
  MAX_TOKEN_TTL_SEC,
  SUPPORTED_EVENT_NAMES,
  normalizeEventNames,
  resolveEffectiveTrustPolicy,
  getEffectiveTrustPolicy,
  buildValidatedPolicyConfig,
  getTrustPolicy,
  verifyJwt,
  verifyGitHubActionsToken,
  resetCacheForTests,
};
