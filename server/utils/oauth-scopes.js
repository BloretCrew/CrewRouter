'use strict';

const CLI_SCOPES = Object.freeze(['gateway:invoke', 'events:report', 'console:read', 'console:write', 'keys:manage',
  'providers:manage', 'authorizations:manage', 'admin:manage', 'connector:manage', 'shortcuts:manage']);
// Reporting usage events is deliberately not high risk; the console/admin scopes are.
// connector:manage lets a client enroll this machine as a remotely driven
// connector, so it requires the same step-up as console scopes.
const HIGH_RISK_SCOPES = new Set(['console:read', 'console:write', 'keys:manage',
  'providers:manage', 'authorizations:manage', 'admin:manage', 'connector:manage', 'shortcuts:manage']);

function accountScopes(scope, user) {
  return String(scope || '').split(/\s+/).filter(s => s && (s !== 'admin:manage' || user.is_admin === true));
}

function consoleScope(method, pathname) {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/oauth/me' && method === 'GET') return 'identity';
  if ((path === '/oauth/authorizations' && method === 'GET') ||
      (path === '/oauth/authorizations/revoke' && method === 'POST')) return 'authorizations:manage';
  // Connector self-enrollment lives under /api/user and has no API Key
  // permission entry; map it before the session-only check so an OAuth token
  // carrying connector:manage can reach the handler.
  if (path === '/api/user/connectors' || path.startsWith('/api/user/connectors/')) return 'connector:manage';
  if (path === '/api/user/github-actions-bindings' || path.startsWith('/api/user/github-actions-bindings/')) return 'github_actions:manage';
  if (path === '/api/user/oauth-app-models' || path.startsWith('/api/user/oauth-app-models/')) return 'keys:manage';
  const { isSessionOnly } = require('../constants/route-access');
  if (isSessionOnly(path)) return null;
  const permission = require('./api-key-permissions').matchPermission(method, path);
  if (!permission) return null;
  const id = permission.id;
  if (permission.adminOnly || id.startsWith('admin.')) return 'admin:manage';
  if (permission.group === 'keys' && id !== 'keys.read') return 'keys:manage';
  // Provider responses may contain upstream credentials, including on GET.
  if (id.startsWith('providers.') || id === 'models.write') return 'providers:manage';
  if (id.startsWith('shortcuts.')) return method === 'GET' || method === 'HEAD' ? 'console:read' : 'shortcuts:manage';
  if (permission.group === 'gateway' || id === 'events.report') return null;
  return method === 'GET' || method === 'HEAD' ? 'console:read' : 'console:write';
}

module.exports = { CLI_SCOPES, HIGH_RISK_SCOPES, accountScopes, consoleScope };
