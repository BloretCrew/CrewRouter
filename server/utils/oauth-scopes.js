'use strict';

const CLI_SCOPES = Object.freeze(['gateway:invoke', 'events:report', 'console:read', 'console:write', 'keys:manage',
  'providers:manage', 'authorizations:manage', 'admin:manage']);
// Reporting usage events is deliberately not high risk; the console/admin scopes are.
const HIGH_RISK_SCOPES = new Set(['console:read', 'console:write', 'keys:manage',
  'providers:manage', 'authorizations:manage', 'admin:manage']);

function accountScopes(scope, user) {
  return String(scope || '').split(/\s+/).filter(s => s && (s !== 'admin:manage' || user.is_admin === true));
}

function consoleScope(method, pathname) {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/oauth/me' && method === 'GET') return 'identity';
  if ((path === '/oauth/authorizations' && method === 'GET') ||
      (path === '/oauth/authorizations/revoke' && method === 'POST')) return 'authorizations:manage';
  const { isSessionOnly } = require('../constants/route-access');
  if (isSessionOnly(path)) return null;
  const permission = require('./api-key-permissions').matchPermission(method, path);
  if (!permission) return null;
  const id = permission.id;
  if (permission.adminOnly || id.startsWith('admin.')) return 'admin:manage';
  if (permission.group === 'keys' && id !== 'keys.read') return 'keys:manage';
  // Provider responses may contain upstream credentials, including on GET.
  if (id.startsWith('providers.') || id === 'models.write') return 'providers:manage';
  if (permission.group === 'gateway' || id === 'events.report') return null;
  return method === 'GET' || method === 'HEAD' ? 'console:read' : 'console:write';
}

module.exports = { CLI_SCOPES, HIGH_RISK_SCOPES, accountScopes, consoleScope };
