'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const OPERATIONS_PATH = path.resolve(__dirname, '../../sdk/contract/operations.json');

let cachedOperations = null;

function loadOperations() {
  if (cachedOperations) return cachedOperations;
  try {
    const raw = fs.readFileSync(OPERATIONS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.operations) ? parsed.operations : [];
    cachedOperations = {
      list,
      byId: new Map(list.map((op) => [op.operationId, op])),
    };
  } catch {
    cachedOperations = { list: [], byId: new Map() };
  }
  return cachedOperations;
}

function maskSecretValue(value) {
  if (typeof value !== 'string') return '***';
  const trimmed = value.trim();
  if (trimmed.length <= 10) return '***';
  return `${trimmed.slice(0, 6)}***${trimmed.slice(-4)}`;
}

const SENSITIVE_KEY_RE = /^(?:password|password_hash|secret|secret_hash|client_secret|refresh_token|access_token|token_hash|private_key|api_secret|upstream_key|upstream_api_key|encrypted_key|cookie|csrf_token|totp_secret|recovery_codes)$/i;
const TOKEN_LIKE_KEY_RE = /^(?:token|api_key|apiKey|key_value)$/i;

function sanitizePayload(data, options = {}, depth = 0) {
  if (depth > 12 || data === null || data === undefined) return data;
  if (typeof data === 'string') {
    if (/^(?:sk-|crh_|rt_|ghp_|AIza)[A-Za-z0-9._-]{12,}$/.test(data) && !options.allowCreatedKey) {
      return maskSecretValue(data);
    }
    return data;
  }
  if (typeof data !== 'object') return data;
  if (Array.isArray(data)) {
    return data.map((item) => sanitizePayload(item, options, depth + 1));
  }
  const out = {};
  for (const [key, val] of Object.entries(data)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = val ? '[REDACTED]' : val;
      continue;
    }
    if (TOKEN_LIKE_KEY_RE.test(key) && typeof val === 'string' && val.length > 10) {
      out[key] = options.allowCreatedKey ? val : maskSecretValue(val);
      continue;
    }
    out[key] = sanitizePayload(val, options, depth + 1);
  }
  return out;
}

const HIGH_RISK_KEYWORDS = [
  'delete', 'remove', 'revoke', 'disable', 'reset', 'password', 'balance', 'refund',
  'redemption', 'users', 'user-groups', 'teams', 'settings', 'proxy-pool', 'quota-script',
  'script-fix', 'update', 'retention', 'plugins', 'oauth-clients', 'providers', 'setup',
];

function isHighRiskOperation(operation) {
  if (!operation) return true;
  const method = String(operation.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  if (method === 'DELETE') return true;
  const target = `${operation.operationId || ''} ${operation.path || ''}`.toLowerCase();
  return HIGH_RISK_KEYWORDS.some((kw) => target.includes(kw));
}

function canAccessOperation(operation, authContext = {}) {
  if (!operation) return { allowed: false, reason: '未知操作' };
  if (operation.adminOnly && !authContext.isAdmin) {
    return { allowed: false, reason: '该操作需要管理员权限' };
  }
  if (operation.exclusion === 'session_only' && authContext.authType !== 'session') {
    return { allowed: false, reason: '该接口仅支持浏览器登录会话（session_only）' };
  }
  return { allowed: true };
}

function searchOperations({ group, method, search, limit = 25, offset = 0, authContext = {} } = {}) {
  const { list } = loadOperations();
  const normalizedMethod = method ? String(method).trim().toUpperCase() : '';
  const normalizedGroup = group ? String(group).trim().toLowerCase() : '';
  const query = search ? String(search).trim().toLowerCase() : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const filtered = [];
  for (const op of list) {
    const access = canAccessOperation(op, authContext);
    if (!access.allowed) continue;
    if (normalizedMethod && String(op.method || '').toUpperCase() !== normalizedMethod) continue;
    if (normalizedGroup) {
      const opGroup = String(op.feature || op.permissionGroup || '').toLowerCase();
      const pathSeg = String(op.path || '').split('/')[2]?.toLowerCase() || '';
      if (opGroup !== normalizedGroup && pathSeg !== normalizedGroup) continue;
    }
    if (query) {
      const hay = `${op.operationId} ${op.path} ${op.feature || ''} ${op.permission || ''}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }
    filtered.push({
      operationId: op.operationId,
      method: op.method,
      path: op.path,
      feature: op.feature,
      permission: op.permission,
      adminOnly: Boolean(op.adminOnly),
      highRisk: isHighRiskOperation(op),
      hasBody: Boolean(op.request?.body),
    });
  }

  return {
    total: filtered.length,
    offset: safeOffset,
    limit: safeLimit,
    operations: filtered.slice(safeOffset, safeOffset + safeLimit),
  };
}

function resolvePathTemplate(pathTemplate, pathParams = {}) {
  const missing = [];
  const resolved = String(pathTemplate || '/').replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
    const val = pathParams[name];
    if (val === undefined || val === null || val === '') {
      missing.push(name);
      return `:${name}`;
    }
    return encodeURIComponent(String(val));
  });
  if (missing.length > 0) {
    const err = new Error(`缺少路径参数: ${missing.join(', ')}`);
    err.code = 'MISSING_PATH_PARAMS';
    throw err;
  }
  return resolved;
}

function appendQuery(pathname, query) {
  if (!query || typeof query !== 'object') return pathname;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      for (const item of v) params.append(k, String(item));
    } else {
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

function buildInternalHeaders(req, hasBody) {
  const headers = {
    accept: 'application/json',
    'x-cr-mcp-internal': '1',
  };
  if (req?.headers?.authorization) headers.authorization = req.headers.authorization;
  if (req?.headers?.['x-api-key']) headers['x-api-key'] = req.headers['x-api-key'];
  if (req?.headers?.cookie) headers.cookie = req.headers.cookie;
  if (req?.headers?.['x-csrf-token']) headers['x-csrf-token'] = req.headers['x-csrf-token'];
  if (hasBody) headers['content-type'] = 'application/json';
  return headers;
}

/**
 * Execute an HTTP call back into the running Express server using the caller's
 * authentication headers so all auth, permission, edition and audit middlewares apply.
 */
async function callSelfHttp({ req, method = 'GET', targetPath, query, body, timeoutMs = 30000 }) {
  const fullPath = appendQuery(targetPath, query);
  const hasBody = body !== undefined && body !== null && !['GET', 'HEAD'].includes(method.toUpperCase());
  const headers = buildInternalHeaders(req, hasBody);
  const payload = hasBody ? JSON.stringify(body) : null;
  if (payload !== null) {
    headers['content-length'] = String(Buffer.byteLength(payload));
  }

  const localPort = req?.socket?.localPort || req?.app?.get?.('port') || process.env.PORT || 20003;
  const localAddr = req?.socket?.localAddress;
  const host = localAddr && localAddr.includes(':') && !localAddr.startsWith('::ffff:') ? '::1' : '127.0.0.1';

  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: host,
        port: Number(localPort),
        path: fullPath,
        method: method.toUpperCase(),
        headers,
        timeout: timeoutMs,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const contentType = String(response.headers['content-type'] || '');
          let parsed = text;
          if (contentType.includes('application/json') || /^[\s]*[\[{]/.test(text)) {
            try { parsed = JSON.parse(text); } catch { /* keep raw text */ }
          }
          resolve({
            status: response.statusCode || 500,
            ok: (response.statusCode || 500) >= 200 && (response.statusCode || 500) < 300,
            headers: response.headers,
            data: parsed,
          });
        });
      }
    );
    request.on('timeout', () => {
      request.destroy(new Error(`内部请求超时 (${timeoutMs}ms): ${method} ${fullPath}`));
    });
    request.on('error', reject);
    if (payload !== null) request.write(payload);
    request.end();
  });
}

async function invokeContractOperation({
  req,
  authContext,
  operationId,
  pathParams,
  query,
  body,
  confirm = false,
  callHttp = callSelfHttp,
}) {
  const { byId } = loadOperations();
  const operation = byId.get(operationId);
  if (!operation) {
    return {
      ok: false,
      status: 404,
      error: `未找到 operationId: ${operationId}，请先使用 cr_list_operations 查询`,
    };
  }

  const access = canAccessOperation(operation, authContext);
  if (!access.allowed) {
    return { ok: false, status: 403, error: access.reason };
  }

  const resolvedPath = resolvePathTemplate(operation.path, pathParams);
  if (isHighRiskOperation(operation) && confirm !== true) {
    return {
      ok: false,
      requiresConfirmation: true,
      message: '该操作属于高危写操作。请向用户确认影响后，携带 confirm: true 再次调用。',
      preview: {
        operationId: operation.operationId,
        method: operation.method,
        path: resolvedPath,
        query: query || null,
        body: sanitizePayload(body),
      },
    };
  }

  const response = await callHttp({
    req,
    method: operation.method,
    targetPath: resolvedPath,
    query,
    body,
  });

  return {
    ok: response.ok,
    status: response.status,
    operationId: operation.operationId,
    data: sanitizePayload(response.data),
  };
}

module.exports = {
  loadOperations,
  sanitizePayload,
  isHighRiskOperation,
  canAccessOperation,
  searchOperations,
  resolvePathTemplate,
  callSelfHttp,
  invokeContractOperation,
};
