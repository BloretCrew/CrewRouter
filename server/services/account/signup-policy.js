'use strict';

// 注册策略：解析 auth_providers 并按 edition、运行时和邀请决定是否允许开户。
const { DEFAULT_AUTH_PROVIDERS } = require('./config');

const SIGNUP_MODES = new Set(['auto', 'invite', 'closed']);
const COLLISION_MODES = new Set(['require_proof', 'reject', 'allow']);

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(
    value
      .filter(item => typeof item === 'string')
      .map(item => item.trim().toLowerCase())
      .filter(Boolean)
  ));
}

function resolveSignupPolicy(providers, provider) {
  const defaults = DEFAULT_AUTH_PROVIDERS[provider] || {};
  const raw = providers?.[provider] && typeof providers[provider] === 'object' ? providers[provider] : {};
  const config = { ...defaults, ...raw };

  const enabled = typeof config.enabled === 'boolean' ? config.enabled : defaults.enabled !== false;
  const signup = SIGNUP_MODES.has(config.signup) ? config.signup : (defaults.signup || 'invite');
  const allowedOrganizations = normalizeStringList(config.allowed_organizations);
  const allowedTenants = normalizeStringList(config.allowed_tenants);

  // GitHub 的 auto 必须有组织白名单，否则等同 closed，避免任意 GitHub 账号开户。
  let effectiveSignup = signup;
  if (provider === 'github' && signup === 'auto' && allowedOrganizations.length === 0) {
    effectiveSignup = 'closed';
  }

  return {
    provider,
    enabled,
    signup,
    effectiveSignup,
    allowedOrganizations,
    allowedTenants,
    emailCollision: COLLISION_MODES.has(config.email_collision) ? config.email_collision : 'require_proof',
    forcePasswordSetup: config.force_password_setup === true,
    requireVerifiedEmail: config.require_verified_email !== false,
    baseUrl: typeof config.base_url === 'string' ? config.base_url : 'https://github.com',
    apiBaseUrl: typeof config.api_base_url === 'string' ? config.api_base_url : 'https://api.github.com',
  };
}

// 登录方式是否适用于当前实例。外部 OAuth 登录与密码仅 Team 版；通行密钥在 Personal/Team。
function providerAvailable(provider, { edition, runtime, authMode } = {}) {
  const desktopLocal = runtime === 'desktop-local';
  if (desktopLocal) return provider === 'passport';
  if (['github', 'claude', 'google', 'apple', 'x', 'openai', 'linuxdo', 'discord', 'microsoft', 'qq', 'wechat', 'dingtalk', 'password'].includes(provider)) return edition === 'team';
  if (provider === 'feishu') return edition === 'team' && (!authMode || authMode === 'feishu');
  if (provider === 'passport') return edition === 'personal' || authMode === 'passport' || !authMode;
  if (provider === 'passkey') return edition === 'personal' || edition === 'team';
  return false;
}

function evaluateGithubAccess(policy, { organizations = [], hasInvite = false } = {}) {
  if (!policy?.enabled) return { allowedNewAccount: false, reason: 'disabled' };
  if (policy.effectiveSignup === 'closed') return { allowedNewAccount: false, reason: 'closed' };
  const memberOrgs = normalizeStringList(organizations);
  if (policy.allowedOrganizations.length) {
    const allowed = policy.allowedOrganizations.some(org => memberOrgs.includes(org));
    if (!allowed) return { allowedNewAccount: false, reason: 'organization_not_allowed' };
  }
  if (policy.effectiveSignup === 'invite' && !hasInvite) {
    return { allowedNewAccount: false, reason: 'invite_required' };
  }
  return { allowedNewAccount: true, reason: 'allowed' };
}

function evaluateClaudeAccess(policy, { hasInvite = false } = {}) {
  if (!policy?.enabled) return { allowedNewAccount: false, reason: 'disabled' };
  if (policy.effectiveSignup === 'closed') return { allowedNewAccount: false, reason: 'closed' };
  if (policy.effectiveSignup === 'invite' && !hasInvite) {
    return { allowedNewAccount: false, reason: 'invite_required' };
  }
  return { allowedNewAccount: true, reason: 'allowed' };
}

function evaluateFederatedAccess(policy, { hasInvite = false } = {}) {
  if (!policy?.enabled) return { allowedNewAccount: false, reason: 'disabled' };
  if (policy.effectiveSignup === 'closed') return { allowedNewAccount: false, reason: 'closed' };
  if (policy.effectiveSignup === 'invite' && !hasInvite) {
    return { allowedNewAccount: false, reason: 'invite_required' };
  }
  return { allowedNewAccount: true, reason: 'allowed' };
}

module.exports = {
  SIGNUP_MODES,
  COLLISION_MODES,
  normalizeStringList,
  resolveSignupPolicy,
  providerAvailable,
  evaluateGithubAccess,
  evaluateClaudeAccess,
  evaluateFederatedAccess,
};
