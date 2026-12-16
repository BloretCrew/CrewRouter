#!/usr/bin/env node
'use strict';

// SDK contract generator.
//
// Inputs:
//   - server/routes/mounts.js          declarative mount table
//   - server/routes/*.js               Express routers (parsed with acorn)
//   - public/js/api-key-permissions.json + server/utils/api-key-permissions.js
//   - server/constants/route-access.js
//
// Outputs (deterministic, committed):
//   - sdk/contract/operations.json
//   - sdk/contract/openapi.json
//   - sdk/typescript/src/generated/operations.ts
//   - docs/api/reference.md
//
// Usage:
//   node sdk/codegen/generate.mjs
//   node sdk/codegen/generate.mjs --check   # fail if outputs are stale

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as acorn from 'acorn';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const require = createRequire(import.meta.url);

const { REAL_MOUNTS } = require(path.join(ROOT, 'server/routes/mounts.js'));
const { matchPermission } = require(path.join(ROOT, 'server/utils/api-key-permissions.js'));
const {
  isSessionOnly,
  isPublicPath,
  isGatewayOrEventPath,
} = require(path.join(ROOT, 'server/constants/route-access.js'));

const ROUTES_DIR = path.join(ROOT, 'server/routes');
const OUT_MANIFEST = path.join(ROOT, 'sdk/contract/operations.json');
const OUT_OPENAPI = path.join(ROOT, 'sdk/contract/openapi.json');
const OUT_OPENAPI_DOCS = path.join(ROOT, 'docs/api/openapi.json');
const OUT_TS = path.join(ROOT, 'sdk/typescript/src/generated/operations.ts');
const OUT_PY = path.join(ROOT, 'sdk/python/src/crewrouter/generated/operations.py');
const OUT_GO = path.join(ROOT, 'sdk/go/operations_gen.go');
const OUT_REFERENCE = path.join(ROOT, 'docs/api/reference.md');

const HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    const value = node[key];
    if (value && typeof value === 'object') walk(value, visit);
  }
}

function literalString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((quasi) => quasi.value.cooked).join('');
  }
  return null;
}

function requireTarget(node) {
  if (!node || node.type !== 'CallExpression') return null;
  if (node.callee?.type !== 'Identifier' || node.callee.name !== 'require') return null;
  return literalString(node.arguments[0]);
}

function resolveModule(fromFile, request) {
  if (!request || !request.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), request);
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function normalizeRoutePath(value) {
  let route = String(value || '').trim();
  if (!route) return '/';
  if (!route.startsWith('/')) route = `/${route}`;
  // Express path-to-regexp constraints are irrelevant for the contract surface.
  route = route.replace(/:[A-Za-z0-9_]+(?:\([^)]*\))?/g, (match) => {
    const name = match.slice(1).split('(')[0];
    return `:${name}`;
  });
  return route.replace(/\/{2,}/g, '/');
}

function joinPath(prefix, route) {
  const base = prefix === '/' ? '' : prefix.replace(/\/+$/, '');
  const suffix = route === '/' ? '' : route;
  const joined = `${base}${suffix}` || '/';
  return joined.replace(/\/{2,}/g, '/') || '/';
}

function parseFile(file, prefix, visited, collected) {
  if (visited.has(file)) return;
  visited.add(file);
  const source = fs.readFileSync(file, 'utf8');
  if (!/express\.Router\(\)|Router\(\)/.test(source)) return;

  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowHashBang: true,
    });
  } catch (error) {
    throw new Error(`Failed to parse ${path.relative(ROOT, file)}: ${error.message}`);
  }

  walk(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee;
    if (!callee || callee.type !== 'MemberExpression' || callee.computed) return;

    const objectName = callee.object?.type === 'Identifier' ? callee.object.name : null;
    const method = callee.property?.type === 'Identifier' ? callee.property.name : null;
    if (objectName !== 'router' || !method) return;

    if (HTTP_METHODS.has(method)) {
      const route = literalString(node.arguments[0]);
      if (!route) return;
      collected.push({
        file,
        method: method.toUpperCase(),
        route: normalizeRoutePath(route),
        fullPath: joinPath(prefix, normalizeRoutePath(route)),
        streaming: source.includes('text/event-stream'),
      });
      return;
    }

    // router.route('/x').get(...).post(...)
    if (method === 'route') {
      const route = literalString(node.arguments[0]);
      if (!route) return;
      const tail = source.slice(node.end, node.end + 400);
      for (const verb of HTTP_METHODS) {
        if (new RegExp(`\\.${verb}\\(`).test(tail)) {
          collected.push({
            file,
            method: verb.toUpperCase(),
            route: normalizeRoutePath(route),
            fullPath: joinPath(prefix, normalizeRoutePath(route)),
            streaming: source.includes('text/event-stream'),
          });
        }
      }
      return;
    }

    if (method !== 'use') return;
    let childPrefix = prefix;
    let index = 0;
    const first = node.arguments[0];
    if (literalString(first) !== null) {
      childPrefix = joinPath(prefix, normalizeRoutePath(literalString(first)));
      index = 1;
    } else if (first?.type === 'ArrayExpression') {
      const paths = first.elements.map(literalString).filter((value) => value !== null);
      if (paths.length) {
        for (const childPath of paths) {
          for (let argIndex = 1; argIndex < node.arguments.length; argIndex += 1) {
            const target = requireTarget(node.arguments[argIndex]);
            const childFile = resolveModule(file, target);
            if (childFile) parseFile(childFile, joinPath(prefix, normalizeRoutePath(childPath)), visited, collected);
          }
        }
        return;
      }
    }
    for (; index < node.arguments.length; index += 1) {
      const target = requireTarget(node.arguments[index]);
      const childFile = resolveModule(file, target);
      if (childFile) parseFile(childFile, childPrefix, visited, collected);
    }
  });
}

function camel(value) {
  return String(value)
    .replace(/[^A-Za-z0-9]+(.)?/g, (_, ch) => (ch ? ch.toUpperCase() : ''))
    .replace(/^[A-Z]/, (ch) => ch.toLowerCase());
}

const ACTION_SUFFIX = /^(refresh|ping|test|sync|fetch|cleanup|toggle|enable|disable|reset|verify|approve|revoke|rotate|run|purge|compress|check|apply|upload|redeem|read|seen|join|leave|summary|search|cancel|batch|import|export|order|analyze|fix|add|remove|reorder|star|hide|publish|grant)(?:-|$)/;
const GATEWAY_CANONICAL = /^\/v1\/(?:chat\/completions|messages|responses|models)$/;

function operationName(fullPath, method) {
  const isGateway = GATEWAY_CANONICAL.test(fullPath);
  let segments = fullPath.replace(/^\/v1\//, '').replace(/^\/api\//, '').split('/').filter(Boolean);
  if (segments.length === 0) segments = ['root'];

  const namespace = camel(segments.shift() || 'root');
  let actionVerb = null;
  const lastRaw = segments[segments.length - 1];
  if (lastRaw && !lastRaw.startsWith(':') && ACTION_SUFFIX.test(lastRaw)) {
    actionVerb = camel(lastRaw);
    segments.pop();
  }

  const resources = [];
  for (const segment of segments) {
    if (segment.startsWith(':')) {
      const name = segment.slice(1);
      resources.push(`by${camel(name).replace(/^./, (ch) => ch.toUpperCase())}`);
    } else {
      resources.push(camel(segment));
    }
  }

  const last = segments[segments.length - 1] || '';
  let verb;
  if (actionVerb) verb = actionVerb;
  else if (method === 'GET') verb = last.startsWith(':') ? 'get' : 'list';
  else if (method === 'POST') verb = 'create';
  else if (method === 'PUT' || method === 'PATCH') verb = 'update';
  else if (method === 'DELETE') verb = 'delete';
  else verb = method.toLowerCase();

  let id = [namespace, ...resources, verb].filter(Boolean).join('.');
  if (isGateway) id = `gateway.${id}`;
  return id.replace(/\.+/g, '.').replace(/\.$/, '');
}

function classify(mount, entry) {
  const fullPath = entry.fullPath;
  const sessionOnly = isSessionOnly(fullPath);
  const oauthOnly = fullPath === '/oauth/me';
  const publicPath = isPublicPath(fullPath);
  const gatewayOrEvent = isGatewayOrEventPath(fullPath);
  const permission = sessionOnly ? null : matchPermission(entry.method, fullPath);
  const dynamic = fullPath.includes('*');
  const streaming = (entry.method === 'POST' && /\/v1\/(?:chat\/completions|messages|responses)$/.test(fullPath))
    || (entry.method === 'POST' && /\/api\/(?:chat\/completions|messages|responses)$/.test(fullPath))
    || ['/api/admin/providers/:id/analyze-script-error', '/api/admin/providers/:id/fix-script', '/api/agent/manage/runs', '/api/agent/manage/approvals/:id', '/api/playground/chat'].includes(fullPath);

  let authModes;
  if (oauthOnly) authModes = ['oauth'];
  else if (sessionOnly) authModes = ['session'];
  else if (publicPath) authModes = [];
  else if (gatewayOrEvent) authModes = ['api_key', 'oauth'];
  else if (permission) authModes = ['api_key', 'session'];
  else authModes = ['session'];

  let sdkStatus = 'generated';
  let exclusion = null;
  if (sessionOnly) {
    sdkStatus = 'excluded';
    exclusion = 'session_only';
  } else if (oauthOnly) {
    sdkStatus = 'excluded';
    exclusion = 'oauth_only';
  } else if (dynamic) {
    sdkStatus = 'manual';
  } else if (streaming) {
    sdkStatus = 'manual';
  } else if (!permission && !publicPath && !gatewayOrEvent) {
    sdkStatus = 'excluded';
    exclusion = 'permission_not_configured';
  } else if (mount.feature === 'demo') {
    sdkStatus = 'excluded';
    exclusion = 'demo_only';
  }
  if (fullPath === '/api/playground/chat') {
    sdkStatus = 'manual';
    exclusion = null;
  }
  if (entry.method === 'POST' && ['/v1/interactions', '/v1beta/interactions'].includes(fullPath)) {
    sdkStatus = 'manual';
    exclusion = null;
  }

  return {
    permission,
    adminOnly: false,
    authModes,
    streaming,
    dynamic,
    sdkStatus,
    exclusion,
  };
}

function collectOperations() {
  const operations = [];
  const seen = new Set();

  for (const mount of REAL_MOUNTS) {
    if (mount.runtime === 'nested' || mount.runtime === 'demo') continue;
    const modulePath = path.resolve(ROUTES_DIR, mount.module);
    const file = [modulePath, `${modulePath}.js`, path.join(modulePath, 'index.js')]
      .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
    if (!file) continue;
    const collected = [];
    parseFile(file, mount.mount, new Set(), collected);
    for (const entry of collected) {
      const key = `${entry.method} ${entry.fullPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const info = classify(mount, entry);
      const operationId = operationName(entry.fullPath, entry.method);
      const responseSchema = managementResponseSchema(operationId);
      const responseKind = info.streaming || operationId === 'admin.policyHits.stream.list' ? 'sse'
        : ['agent.images.byId.content.list', 'agent.manage.attachments.byId.content.list'].includes(operationId) ? 'binary'
          : operationId === 'admin.policies.metrics.list' ? 'text'
            : ['user.usageLogs.export', 'user.traceSessions.byPublicId.export', 'admin.usageLogs.export'].includes(operationId) ? 'mixed'
              : ['oauth.authorize.list', 'oauth.device.list'].includes(operationId) ? 'html'
                : ['auth.feishu.list', 'auth.feishu.callback.list', 'auth.passport.list', 'auth.passport.callback.list', 'auth.passport.cancel', 'auth.logout.list', 'oauth.authorize.approve'].includes(operationId) ? 'redirect'
                  : operationId === 'auth.login.create' ? 'mixed'
                    : 'json';
      operations.push({
        operationId: operationName(entry.fullPath, entry.method),
        method: entry.method,
        path: entry.fullPath,
        aliases: [],
        module: path.relative(ROOT, entry.file),
        mount: mount.mount,
        feature: mount.feature,
        permission: info.permission?.id || null,
        permissionGroup: info.permission?.group || null,
        adminOnly: info.permission?.adminOnly === true,
        authModes: info.authModes,
        streaming: info.streaming,
        dynamic: info.dynamic,
        request: {
          body: ['POST', 'PUT', 'PATCH'].includes(entry.method) ? 'json' : null,
          contentTypes: ['POST', 'PUT', 'PATCH'].includes(entry.method) ? ['application/json'] : [],
          schemaRef: null,
        },
        response: {
          kind: operationId === 'oauth.device.authorize.create' ? 'text'
            : ['playground.chat.create', 'interactions.create', 'v1beta.interactions.create', 'models.create', 'v1beta.models.create'].includes(operationId) ? 'mixed'
              : responseKind,
          schemaRef: responseSchema?.$ref ? responseSchema.$ref : null,
          schema: responseSchema,
          schemaStatus: responseSchema ? 'typed' : 'untyped',
          ...(operationName(entry.fullPath, entry.method) === 'admin.policies.metrics.list' ? { mediaType: 'text/plain; version=0.0.4' } : {}),
          ...(['agent.images.byId.content.list', 'agent.manage.attachments.byId.content.list'].includes(operationName(entry.fullPath, entry.method)) ? { mediaType: 'application/octet-stream' } : {}),
          ...(operationId === 'user.usageLogs.export' ? { mediaType: 'text/csv; charset=utf-8', mediaTypes: ['text/csv; charset=utf-8'] } : {}),
          ...(operationId === 'user.traceSessions.byPublicId.export' ? { mediaTypes: ['application/json', 'text/csv; charset=utf-8'] } : {}),
          ...(operationId === 'admin.usageLogs.export' ? { mediaType: 'text/csv; charset=utf-8', mediaTypes: ['text/csv; charset=utf-8'] } : {}),
          ...(operationId === 'oauth.device.authorize.create' ? { mediaType: 'text/plain; charset=utf-8' } : {}),
          ...(operationId === 'admin.policyHits.stream.list' ? { mediaType: 'text/event-stream; charset=utf-8' } : {}),
          ...(['oauth.authorize.list', 'oauth.device.list'].includes(operationId) ? { mediaType: 'text/html; charset=utf-8' } : {}),
          ...(['auth.feishu.list', 'auth.feishu.callback.list', 'auth.passport.list', 'auth.passport.callback.list', 'auth.passport.cancel', 'auth.logout.list', 'oauth.authorize.approve'].includes(operationId) ? { mediaType: 'text/html; charset=utf-8', redirectStatus: 302 } : {}),
          ...(operationId === 'auth.login.create' ? { mediaType: 'application/json', mediaTypes: ['application/json', 'text/html'], redirectStatus: 302 } : {}),
          ...(operationId === 'playground.chat.create' ? { mediaTypes: ['application/json', 'text/event-stream'] } : {}),
          ...(['interactions.create', 'v1beta.interactions.create'].includes(operationId) ? { mediaTypes: ['application/json', 'text/event-stream'] } : {}),
          ...(['models.create', 'v1beta.models.create'].includes(operationId) ? { mediaTypes: ['application/json', 'text/event-stream'] } : {}),
          ...(['agent.manage.runs.create', 'agent.manage.approvals.byId.create', 'admin.providers.byId.analyzeScriptError', 'admin.providers.byId.fixScript'].includes(operationId) ? { mediaType: 'text/event-stream' } : {}),
        },
        limits: { body: mount.feature === 'gateway' ? '50mb' : '2mb' },
        sdkStatus: info.sdkStatus,
        exclusion: info.exclusion,
        contractVersion: 1,
      });
    }
  }

  // /v1 and /api mount the same router. Canonical paths:
  //   - gateway completions/models -> /v1/*
  //   - everything else (cache, etc.) -> /api/*
  // The non-canonical twin is kept in the manifest as an excluded alias so
  // coverage checks still see it, but generated method trees stay unique.
  for (const op of operations) {
    if (op.path.startsWith('/api/')) {
      const canonicalPath = op.path.replace(/^\/api\//, '/v1/');
      if (!GATEWAY_CANONICAL.test(canonicalPath)) continue;
      const canonical = operations.find((candidate) => candidate.method === op.method && candidate.path === canonicalPath);
      if (canonical) {
        canonical.aliases.push(op.path);
        op.sdkStatus = 'excluded';
        op.exclusion = 'alias';
      }
    } else if (op.path.startsWith('/v1/') && !GATEWAY_CANONICAL.test(op.path)) {
      const canonicalPath = op.path.replace(/^\/v1\//, '/api/');
      const canonical = operations.find((candidate) => candidate.method === op.method && candidate.path === canonicalPath);
      if (canonical) {
        canonical.aliases.push(op.path);
        op.sdkStatus = 'excluded';
        op.exclusion = 'alias';
      }
    }
  }

  const filtered = operations;

  // Stable operationIds with deterministic collision suffixes. Aliases do not
  // participate in naming so they cannot steal a canonical method name.
  const used = new Map();
  for (const op of filtered.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`))) {
    if (op.sdkStatus === 'excluded' && op.exclusion === 'alias') {
      op.operationId = `${op.operationId}.alias`;
      continue;
    }
    const base = op.operationId;
    const count = used.get(base) || 0;
    used.set(base, count + 1);
    if (count > 0) op.operationId = `${base}${count + 1}`;
  }

  const geminiWildcardList = filtered.find((op) => op.operationId === 'v1beta.models.list2');
  if (geminiWildcardList) {
    geminiWildcardList.response.schema = managementResponseSchema('v1beta.models.list2');
    geminiWildcardList.response.schemaRef = null;
    geminiWildcardList.response.schemaStatus = 'typed';
  }

  return filtered.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
}

function openApiPath(expressPath) {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function managementSchemas() {
  const nullableString = { type: ['string', 'null'] };
  const numberOrString = { oneOf: [{ type: 'number' }, { type: 'string' }] };
  const object = (properties, required = []) => ({
    type: 'object', properties, required, additionalProperties: true,
  });
  return {
    ApiKeyTag: object({ id: { oneOf: [{ type: 'integer' }, { type: 'string' }] }, name: { type: 'string' }, color: nullableString }, ['id', 'name']),
    ApiKeyModelQueueItem: object({
      model_id: { type: 'string' }, name: nullableString, sort_order: { type: 'integer' },
    }, ['model_id']),
    ApiKeyHarnessModel: object({
      harness: { type: 'string' }, model_id: { type: 'string' }, name: { type: 'string' },
      provider_name: { type: 'string' }, label: { type: 'string' },
    }, ['harness', 'model_id', 'name', 'provider_name', 'label']),
    AvailableHarness: object({ id: { type: 'string' }, label: { type: 'string' } }, ['id', 'label']),
    ApiKeyHarnessModelsResponse: object({
      harness_models: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyHarnessModel' } },
      available_harnesses: { type: 'array', items: { $ref: '#/components/schemas/AvailableHarness' } },
    }, ['harness_models', 'available_harnesses']),
    RequestModelBinding: object({
      request_model_name: { type: 'string' }, harness: nullableString, model_id: { type: 'string' },
      name: { type: 'string' }, provider_name: { type: 'string' },
      created_at: nullableString, last_used_at: nullableString,
    }, ['request_model_name', 'model_id', 'name', 'provider_name']),
    RequestModelBindingTarget: object({
      id: { type: 'string' }, name: { type: 'string' }, alias: nullableString, upstream_model_id: nullableString,
    }, ['id', 'name']),
    ApiKeyRequestModelBindingsResponse: object({
      bindings: { type: 'array', items: { $ref: '#/components/schemas/RequestModelBinding' } },
      models: { type: 'array', items: { $ref: '#/components/schemas/RequestModelBindingTarget' } },
      available_harnesses: { type: 'array', items: { $ref: '#/components/schemas/AvailableHarness' } },
    }, ['bindings', 'models', 'available_harnesses']),
    ApiKeyRequestModelBinding: object({
      request_model_name: { type: 'string' }, harness: nullableString, model_id: { type: 'string' },
      requestModelName: { type: 'string' }, modelId: { type: 'string' },
      name: nullableString, provider_name: nullableString, providerName: nullableString,
      created_at: nullableString, last_used_at: nullableString,
      createdAt: nullableString, lastUsedAt: nullableString,
    }, ['request_model_name', 'model_id']),
    ApiKeyRequestModelBindingsPut: {
      ...object({
        bindings: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyRequestModelBinding' } },
      }, ['bindings']),
      description: 'Complete replacement of the Key request-name mappings. Names are trimmed and lowercased. At most 100 entries; names are at most 255 characters and may not contain control characters or use the reserved fusion prefix. A null harness means every Harness; a harness-scoped rule wins over the general rule with the same name. Every target model must be authorized for the Key owner.',
    },
    ApiKeyRequestModelBindingSaved: object({
      requestModelName: { type: 'string' }, request_model_name: { type: 'string' },
      harness: nullableString,
      modelId: { type: 'string' }, model_id: { type: 'string' },
      name: { type: 'string' }, provider_name: { type: 'string' }, providerName: { type: 'string' },
      created_at: nullableString, createdAt: nullableString,
      last_used_at: nullableString, lastUsedAt: nullableString,
    }, ['requestModelName', 'request_model_name', 'modelId', 'model_id', 'name', 'provider_name', 'created_at', 'last_used_at']),
    ApiKeyRequestModelBindingsUpdateResponse: object({
      success: { const: true },
      bindings: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyRequestModelBindingSaved' } },
    }, ['success', 'bindings']),
    ApiKeyMember: object({
      id: { type: 'integer' }, username: { type: 'string' }, email: nullableString,
    }, ['id', 'username']),
    ApiKeyOwner: object({
      id: { type: 'integer' }, username: { type: 'string' }, email: nullableString,
    }, ['id', 'username']),
    ApiKeyListItem: object({
      id: { type: 'integer' }, name: { type: 'string' }, key_group: { type: 'string' },
      key_prefix: nullableString,
      key_value: { ...nullableString, description: 'Redacted as null unless the credential has keys.secret and the key is owned by the caller.' },
      permissions: { type: 'array', items: { type: 'string' } },
      custom_model_name: { type: 'string' }, current_model_id: nullableString,
      current_model_name: nullableString, current_model_provider_name: nullableString,
      is_system: { type: 'boolean' }, created_at: nullableString, last_used_at: nullableString,
      expires_at: nullableString, signature_enabled: { type: 'boolean' }, signature_template: { type: 'string' },
      api_signature_enabled: { type: 'boolean' }, api_signature_template: { type: 'string' },
      quota_warning_enabled: { type: 'boolean' }, swallow_images: { type: 'boolean' },
      crewrouter_commands: { type: 'boolean' }, enabled: { type: 'boolean' },
      schedule_enabled: { type: 'boolean' }, schedule_on_time: nullableString, schedule_off_time: nullableString,
      schedule_days: { type: 'array', items: { type: 'integer' } }, schedule_timezone: nullableString,
      current_model_test_ok: { type: ['boolean', 'null'] }, current_model_test_latency_ms: { type: ['integer', 'null'] },
      current_model_test_tokens_per_second: { type: ['number', 'null'] }, current_model_test_tested_at: nullableString,
      total_tokens: numberOrString, total_cost: numberOrString, total_requests: numberOrString,
      tags: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyTag' } },
      model_queue: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyQueueItem' } },
      harness_models: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyHarnessModel' } },
      request_model_bindings: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyRequestModelBinding' } },
      owner: { anyOf: [{ $ref: '#/components/schemas/ApiKeyOwner' }, { type: 'null' }] },
      members: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyMember' } },
      member_count: { type: 'integer' }, is_owner: { type: 'boolean' }, is_co_key: { type: 'boolean' },
      key_type: { type: 'string', enum: ['normal', 'co_key'] },
      co_key_role: { type: ['string', 'null'], enum: ['owner', 'member', null] },
    }, ['id', 'name', 'key_value', 'permissions', 'enabled', 'tags', 'model_queue']),
    DailyUsageItem: object({
      date: { type: 'string', format: 'date' }, total_tokens: numberOrString,
      total_cost: numberOrString, total_requests: numberOrString,
    }, ['date', 'total_tokens', 'total_cost', 'total_requests']),
    ApiKeyDailyUsageItem: object({
      date: { type: 'string', format: 'date' }, model_id: { type: 'string' },
      model_name: nullableString, tokens: numberOrString, cost: numberOrString, requests: numberOrString,
    }, ['date', 'model_id', 'tokens', 'cost', 'requests']),
    UserKeyTag: object({
      id: { type: 'integer' }, name: { type: 'string' }, color: { type: 'string' },
      sort_order: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' },
    }, ['id', 'name', 'color', 'sort_order', 'created_at']),
    ApiKeyMember: object({
      id: { type: 'integer' }, username: { type: 'string' }, email: { type: 'string' },
      created_at: { type: 'string', format: 'date-time' },
    }, ['id', 'username', 'email', 'created_at']),
    ApiKeyMembersResponse: object({
      is_owner: { type: 'boolean' },
      members: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyMember' } },
    }, ['is_owner', 'members']),
    ApiKeyQuotaWarning: object({ quota_warning_enabled: { type: 'boolean' } }),
    ApiKeyFusionConfig: object({
      panel_models: { type: 'array', items: { type: 'string' } },
      judge_model_id: { type: 'string' }, outer_model_id: { type: 'string' },
      fusion_enabled: { type: 'boolean' }, fusion_synthesis_prompt_enabled: { type: 'boolean' },
    }, ['panel_models', 'judge_model_id', 'outer_model_id', 'fusion_enabled', 'fusion_synthesis_prompt_enabled']),
    ApiKeyFusionConfigPut: {
      ...object({
        panel_models: { type: 'array', items: { type: 'string' } },
        judge_model_id: { type: 'string' }, outer_model_id: { type: 'string' },
        fusion_enabled: { type: 'boolean' }, fusion_synthesis_prompt_enabled: { type: 'boolean' },
      }, ['panel_models']),
      description: 'Distinct panel_models are limited to 10 after trimming and deduplication; repeated entries do not consume extra slots.',
    },
    ApiKeyActionSuccess: object({ success: { const: true } }),
    NotificationSettingsResponse: object({ barkEnabled: { type: 'boolean' }, barkServerKey: { type: 'string' }, barkEndpoint: { type: 'string' }, notifyQuota: { type: 'boolean' }, notifyErrors: { type: 'boolean' } }, ['barkEnabled', 'barkServerKey', 'barkEndpoint', 'notifyQuota', 'notifyErrors']),
    NotificationItem: object({ id: { type: ['integer', 'string'] }, type: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, metadata: {}, read_at: nullableString, created_at: { type: 'string', format: 'date-time' } }, ['id', 'type', 'title', 'body', 'metadata', 'read_at', 'created_at']),
    PopupNoticeItem: object({ id: { type: 'integer' }, title: { type: 'string' }, body: { type: 'string' }, closeText: { type: 'string' } }, ['id', 'title', 'body', 'closeText']),
    TwoFactorGenerateResponse: object({ secret: { type: 'string' }, qrcode: { type: 'string', format: 'uri' } }, ['secret', 'qrcode']),
    TwoFactorVerifyResponse: object({ success: { const: true }, userId: { type: ['integer', 'string'] }, username: { type: 'string' } }, ['success', 'userId', 'username']),
    TwoFactorStatusResponse: object({ enabled: { type: 'boolean' } }, ['enabled']),
    UserSignatureResponse: object({ enabled: { type: 'boolean' }, template: { type: 'string' }, api_signature_enabled: { type: 'boolean' }, api_signature_template: { type: 'string' }, defaults: object({ template: { type: 'string' }, variables: { type: 'array', items: { type: 'string' } } }, ['template', 'variables']) }, ['enabled', 'template', 'api_signature_enabled', 'api_signature_template', 'defaults']),
    UserSignatureUpdateResponse: object({ success: { const: true }, enabled: { type: 'boolean' }, template: { type: 'string' }, api_signature_enabled: { type: 'boolean' }, api_signature_template: { type: 'string' } }, ['success', 'enabled', 'template', 'api_signature_enabled', 'api_signature_template']),
    UserSuspensionResponse: object({ suspended: { type: 'boolean' }, suspended_until: nullableString, suspended_reason: { type: 'string' }, suspended_scope: { type: 'string' }, policy_bypass: { type: 'boolean' }, policy_bypass_until: nullableString }, ['suspended', 'suspended_until', 'suspended_reason', 'suspended_scope', 'policy_bypass', 'policy_bypass_until']),
    PolicyRecord: object({
      id: { type: 'integer' }, name: { type: 'string' }, description: { type: 'string' }, scope_type: { enum: ['global', 'team', 'member'] }, scope_id: { type: ['integer', 'null'] },
      effect: { enum: ['deny', 'allow'] }, action: { type: 'string' }, action_options: { type: 'object', additionalProperties: true }, ladder: { type: 'array', items: {} }, priority: { type: 'integer' },
      category: { type: 'string' }, conditions: { type: 'object', additionalProperties: true }, status: { enum: ['draft', 'published', 'archived'] }, version: { type: 'integer' }, group_id: { type: ['integer', 'null'] },
      tags: { type: 'array', items: { type: 'string' } }, rollout_percent: { type: 'integer' }, status_code: { type: 'integer' }, message_template: { type: 'string' }, notify_channels: { type: 'object', additionalProperties: true },
      starts_at: nullableString, ends_at: nullableString, auto_publish_at: nullableString, archived_at: nullableString, bypass_until: nullableString, enabled: { type: 'boolean' },
      created_by: { type: ['integer', 'null'] }, updated_by: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' },
      group_name: nullableString, hits_24h: { type: 'integer' }, blocked_24h: { type: 'integer' },
    }, ['id', 'name', 'scope_type', 'scope_id', 'effect', 'action', 'priority', 'category', 'conditions', 'status', 'version', 'enabled', 'created_at', 'updated_at']),
    PolicyVersion: object({ id: { type: 'integer' }, version: { type: 'integer' }, change_summary: { type: 'string' }, changed_by: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' } }, ['id', 'version', 'created_at']),
    PolicyListResponse: object({ items: { type: 'array', items: { $ref: '#/components/schemas/PolicyRecord' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, ['items', 'total', 'page', 'limit']),
    PolicyDetailResponse: object({ policy: { $ref: '#/components/schemas/PolicyRecord' }, versions: { type: 'array', items: { $ref: '#/components/schemas/PolicyVersion' } }, recent_hits: { type: 'array', items: { type: 'object', additionalProperties: true } } }, ['policy', 'versions', 'recent_hits']),
    PolicyChannel: object({ id: { type: 'integer' }, type: { type: 'string' }, name: { type: 'string' }, config: { type: 'object', additionalProperties: true }, enabled: { type: 'boolean' }, min_severity: { type: 'string' }, created_by: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' } }, ['id', 'type', 'name', 'config', 'enabled', 'min_severity', 'created_at', 'updated_at']),
    PolicyAlertRule: object({ id: { type: 'integer' }, name: { type: 'string' }, event_type: { type: 'string' }, severity: { type: 'string' }, channel_ids: { type: 'array', items: { type: 'integer' } }, aggregate_window_seconds: { type: 'integer' }, silence_window_seconds: { type: 'integer' }, template: { type: 'string' }, enabled: { type: 'boolean' }, created_by: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' } }, ['id', 'name', 'event_type', 'severity', 'channel_ids', 'aggregate_window_seconds', 'silence_window_seconds', 'template', 'enabled', 'created_at']),
    PolicySettingsResponse: object({ global: { type: 'object', additionalProperties: true }, team: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] } }, ['global', 'team']),
    PolicyClientUsage: object({ request_source: { type: 'string' }, requests: { type: 'integer' }, tokens: { type: 'integer' }, hits: { type: 'integer' }, blocked: { type: 'integer' }, label: { type: 'string' } }, ['request_source', 'requests', 'tokens', 'hits', 'blocked', 'label']),
    PolicyGroup: object({ id: { type: 'integer' }, name: { type: 'string' }, description: { type: 'string' }, team_id: { type: ['integer', 'null'] }, color: { type: 'string' }, sort_order: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' }, policy_count: { type: 'integer' } }, ['id', 'name', 'description', 'team_id', 'color', 'sort_order']),
    PolicyExemption: object({ id: { type: ['integer', 'string'] }, policy_id: { type: ['integer', 'null'] }, subject_type: { enum: ['user', 'team', 'api_key'] }, subject_id: { type: 'integer' }, reason: { type: 'string' }, status: { type: 'string' }, starts_at: { type: 'string', format: 'date-time' }, ends_at: nullableString, max_uses: { type: ['integer', 'null'] }, used_count: { type: 'integer' }, granted_by: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' }, policy_name: nullableString, username: nullableString, granted_by_name: nullableString }, ['id', 'subject_type', 'subject_id', 'reason', 'status', 'starts_at', 'created_at']),
    PolicyAppeal: object({ id: { type: ['integer', 'string'] }, policy_id: { type: ['integer', 'null'] }, hit_id: { type: ['integer', 'string', 'null'] }, user_id: { type: 'integer' }, status: { type: 'string' }, reason: { type: 'string' }, resolution: { type: 'string' }, assigned_to: { type: ['integer', 'null'] }, exemption_id: { type: ['integer', 'string', 'null'] }, sla_due_at: nullableString, created_at: { type: 'string', format: 'date-time' }, resolved_at: nullableString, policy_name: nullableString, username: nullableString, hit_reason: nullableString, hit_action: nullableString }, ['id', 'user_id', 'status', 'reason', 'created_at']),
    PolicyMemberItem: object({ id: { type: 'integer' }, username: { type: 'string' }, email: { type: 'string' }, team_id: { type: ['integer', 'null'] }, is_admin: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } }, suspended_at: nullableString, suspended_until: nullableString, suspended_reason: nullableString, suspended_scope: nullableString, policy_bypass: { type: 'boolean' }, policy_bypass_until: nullableString, team_name: nullableString, team_role: nullableString, policy_count: { type: 'integer' }, hits_24h: { type: 'integer' }, last_hit_at: nullableString }, ['id', 'username', 'email', 'is_admin', 'policy_bypass', 'policy_count', 'hits_24h']),
    PolicyApproval: object({ id: { type: 'integer' }, kind: { type: 'string' }, policy_id: { type: ['integer', 'null'] }, requested_by: { type: ['integer', 'null'] }, approver_id: { type: ['integer', 'null'] }, status: { type: 'string' }, payload: { type: 'object', additionalProperties: true }, preview: { type: 'object', additionalProperties: true }, note: { type: 'string' }, expires_at: nullableString, resolved_at: nullableString, created_at: { type: 'string', format: 'date-time' }, updated_at: nullableString, policy_name: nullableString, requested_by_name: nullableString, approver_name: nullableString }, ['id', 'kind', 'status', 'payload', 'preview', 'created_at']),
    PolicyApprovalListResponse: object({ items: { type: 'array', items: { $ref: '#/components/schemas/PolicyApproval' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, ['items', 'total', 'page', 'limit']),
    PolicyApprovalDecisionResponse: object({ approval: { $ref: '#/components/schemas/PolicyApproval' }, applied: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] } }, ['approval', 'applied']),
    PolicySuspensionState: { oneOf: [object({ suspended: { const: false }, expired: { type: 'boolean' }, until: { type: ['string', 'null'], format: 'date-time' }, reason: { type: 'string' } }, ['suspended']), object({ suspended: { const: true }, until: { type: ['string', 'null'], format: 'date-time' }, reason: { type: 'string' }, scope: { type: 'string', enum: ['all', 'api'] }, suspendedAt: { type: 'string', format: 'date-time' } }, ['suspended', 'until', 'reason', 'scope', 'suspendedAt'])] },
    PolicyMemberSuspendResponse: object({ success: { const: true }, state: { $ref: '#/components/schemas/PolicySuspensionState' } }, ['success', 'state']),
    PolicyMemberBulkResult: object({ userId: { type: 'integer' }, ok: { type: 'boolean' }, error: { type: 'string' } }, ['userId', 'ok']),
    PolicyMemberBulkResponse: object({ success: { const: true }, results: { type: 'array', items: { $ref: '#/components/schemas/PolicyMemberBulkResult' } } }, ['success', 'results']),
    PolicyChannelTestResponse: { oneOf: [object({ ok: { const: true }, latency_ms: { type: 'integer' } }, ['ok', 'latency_ms']), object({ ok: { const: false }, error: { type: 'string' }, latency_ms: { type: 'integer' } }, ['ok', 'error', 'latency_ms'])] },
    PolicyTagCount: object({ tag: { type: 'string' }, count: { type: 'integer' } }, ['tag', 'count']),
    AdminPopupNotice: object({ id: { type: 'integer' }, title: { type: 'string' }, body: { type: 'string' }, closeText: { type: 'string' }, enabled: { type: 'boolean' }, seenCount: { type: 'integer' }, createdAt: { type: ['string', 'null'], format: 'date-time' }, updatedAt: { type: ['string', 'null'], format: 'date-time' } }, ['id', 'title', 'body', 'closeText', 'enabled', 'seenCount', 'createdAt', 'updatedAt']),
    AdminPopupNoticeListResponse: object({ items: { type: 'array', items: { $ref: '#/components/schemas/AdminPopupNotice' } } }, ['items']),
    AdminPopupNoticeMutationResponse: object({ success: { const: true }, item: { $ref: '#/components/schemas/AdminPopupNotice' } }, ['success', 'item']),
    AdminPopupNoticeResetResponse: object({ success: { const: true }, cleared: { type: 'integer' } }, ['success', 'cleared']),
    UserInjectPromptItem: object({
      id: { type: 'integer' }, name: { type: 'string' }, content: { type: 'string' }, enabled: { type: 'boolean' },
      sort_order: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' },
      bound_key_ids: { type: 'array', items: { type: 'integer' } },
      bound_keys: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } }, required: ['id', 'name'], additionalProperties: false } },
    }, ['id', 'name', 'content', 'enabled', 'sort_order', 'created_at', 'updated_at', 'bound_key_ids']),
    UserInjectPromptsListResponse: object({ items: { type: 'array', items: { $ref: '#/components/schemas/UserInjectPromptItem' } } }, ['items']),
    UserInjectPromptResponse: object({ item: { $ref: '#/components/schemas/UserInjectPromptItem' } }, ['item']),
    UserInjectPromptDeleteResponse: object({ ok: { const: true } }, ['ok']),
    UserInjectPromptBindingsResponse: object({ ok: { const: true }, bound_key_ids: { type: 'array', items: { type: 'integer' } } }, ['ok', 'bound_key_ids']),
    UserInjectPromptKeysResponse: object({ items: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, key_prefix: { type: 'string' } }, required: ['id', 'name', 'key_prefix'], additionalProperties: false } } }, ['items']),
    AuthInvite: object({ id: { type: 'integer' }, created_by: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' }, expires_at: { type: 'string', format: 'date-time' }, used: { type: 'boolean' }, used_by: { type: ['integer', 'null'] }, used_at: { type: ['string', 'null'], format: 'date-time' }, max_uses: { type: 'integer' }, used_count: { type: 'integer' }, team_id: { type: ['integer', 'null'] }, created_by_name: nullableString, used_by_name: nullableString, team_name: nullableString, status: { type: 'string', enum: ['active', 'expired', 'used'] } }, ['id', 'created_at', 'expires_at', 'max_uses', 'used_count', 'status']),
    AuthInviteCreated: object({ id: { type: 'integer' }, token: { type: 'string' }, url: { type: 'string', format: 'uri' }, expires_at: { type: 'string', format: 'date-time' }, max_uses: { type: 'integer' }, used_count: { type: 'integer' }, team_id: { type: ['integer', 'null'] }, team_name: nullableString, status: { const: 'active' } }, ['id', 'token', 'url', 'expires_at', 'max_uses', 'used_count', 'team_id', 'team_name', 'status']),
    AdminRedemptionCode: object({ id: { type: 'integer' }, code: { type: 'string' }, amount: numberOrString, max_uses: { type: 'integer' }, used_count: { type: 'integer' }, expires_at: nullableString, batch_name: nullableString, created_by: { type: ['integer', 'null'] }, refundable: { type: 'boolean' }, fee_rate: numberOrString, created_at: { type: 'string', format: 'date-time' }, created_by_name: nullableString, actual_uses: numberOrString }, ['id', 'code', 'amount', 'max_uses', 'used_count', 'refundable', 'fee_rate', 'created_at']),
    AdminRedemptionCodesBatchCreated: object({ success: { const: true }, count: { type: 'integer' } }, ['success', 'count']),
    AdminRedemptionCodesGenerated: object({ success: { const: true }, codes: { type: 'array', items: { $ref: '#/components/schemas/AdminRedemptionCode' } } }, ['success', 'codes']),
    AdminRedemptionCodeRefundableBatch: object({ success: { const: true }, updatedCount: { type: 'integer' } }, ['success', 'updatedCount']),
    UpdateStatus: object({ phase: { type: 'string' }, message: { type: 'string' }, progress: { type: 'number' }, currentVersion: nullableString, latestVersion: nullableString, latestName: nullableString, hasUpdate: { type: 'boolean' }, canApply: { type: 'boolean' }, reason: nullableString, error: nullableString, lastCheckedAt: nullableString, updatedAt: { type: 'string', format: 'date-time' }, versionUrl: { type: 'string', format: 'uri' }, packageUrl: { type: 'string', format: 'uri' } }, ['phase', 'message', 'progress', 'currentVersion', 'latestVersion', 'latestName', 'hasUpdate', 'canApply', 'reason', 'error', 'lastCheckedAt', 'updatedAt', 'versionUrl', 'packageUrl']),
    UpdateRuntime: object({ appRoot: nullableString, currentVersion: nullableString, canApply: { type: 'boolean' }, reason: nullableString, isDocker: { type: 'boolean' }, isDistLayout: { type: 'boolean' }, fromSource: { type: 'boolean' } }, ['appRoot', 'currentVersion', 'canApply', 'reason', 'isDocker', 'isDistLayout', 'fromSource']),
    UpdateRuntimeResponse: object({ appRoot: nullableString, currentVersion: nullableString, canApply: { type: 'boolean' }, reason: nullableString, isDocker: { type: 'boolean' }, isDistLayout: { type: 'boolean' }, fromSource: { type: 'boolean' }, status: { $ref: '#/components/schemas/UpdateStatus' }, versionUrl: { type: 'string', format: 'uri' }, packageUrl: { type: 'string', format: 'uri' } }, ['appRoot', 'currentVersion', 'canApply', 'reason', 'isDocker', 'isDistLayout', 'fromSource', 'status', 'versionUrl', 'packageUrl']),
    UpdateCheckResponse: object({ currentVersion: nullableString, latestVersion: { type: 'string' }, latestName: nullableString, hasUpdate: { type: 'boolean' }, canApply: { type: 'boolean' }, reason: nullableString, remote: { type: 'object', properties: { version: { type: 'string' }, latest: { type: 'string' }, name: { type: 'string' }, packageUrl: { type: 'string', format: 'uri' } }, required: ['version'], additionalProperties: true }, appRoot: nullableString, isDocker: { type: 'boolean' }, packageUrl: { type: 'string', format: 'uri' }, versionUrl: { type: 'string', format: 'uri' }, lastCheckedAt: { type: 'string', format: 'date-time' } }, ['currentVersion', 'latestVersion', 'latestName', 'hasUpdate', 'canApply', 'reason', 'remote', 'appRoot', 'isDocker', 'packageUrl', 'versionUrl', 'lastCheckedAt']),
    UpdateApplyResponse: object({ success: { const: true }, restarting: { const: true }, fromVersion: { type: 'string' }, toVersion: { type: 'string' }, message: { type: 'string' } }, ['success', 'restarting', 'fromVersion', 'toVersion', 'message']),
    UserAlertSettings: object({ alertEnabled: { type: 'boolean' }, balanceThreshold: { type: 'number' }, dailyUsageThreshold: { type: 'number' } }, ['alertEnabled', 'balanceThreshold', 'dailyUsageThreshold']),
    UserAlertHistoryItem: object({ id: { type: 'integer' }, user_id: { type: 'integer' }, alert_type: { type: 'string', enum: ['balance_low', 'daily_usage_high', 'abnormal_login'] }, message: { type: 'string' }, details: nullableString, sent_at: { type: 'string', format: 'date-time' } }, ['id', 'user_id', 'alert_type', 'message', 'sent_at']),
    UserAlertSettingsUpdateResponse: object({ success: { const: true } }, ['success']),
    UserAlertTestResponse: object({ success: { const: true }, message: { type: 'string' } }, ['success', 'message']),
    HookNotifyRulesResponse: object({ pushEnabled: { type: 'boolean' }, rules: { type: 'array', maxItems: 0, items: { not: {} } }, selection: object({ harnesses: { type: 'array', items: { type: 'string' } }, eventTypes: { type: 'array', items: { type: 'string' } } }, ['harnesses', 'eventTypes']) }, ['pushEnabled', 'rules', 'selection']),
    HookNotifyPushUpdateResponse: object({ success: { const: true }, pushEnabled: { type: 'boolean' } }, ['success', 'pushEnabled']),
    HookNotifySelectionUpdateResponse: object({ success: { const: true }, ruleCount: { type: 'integer' } }, ['success', 'ruleCount']),
    UserCustomInstructionItem: object({ fingerprint: { type: 'string' }, file: { type: 'string' }, source: { type: 'string' }, chars: { type: 'integer' }, occurrence_count: { type: 'integer' }, first_seen: { type: 'string', format: 'date-time' }, last_seen: { type: 'string', format: 'date-time' }, truncated: { type: 'boolean' }, positions: { type: 'array', items: { type: 'string' } }, sample_record_id: { type: ['integer', 'string', 'null'] }, preview: { type: 'string' } }, ['fingerprint', 'file', 'source', 'chars', 'occurrence_count', 'first_seen', 'last_seen', 'truncated', 'positions', 'sample_record_id', 'preview']),
    UserCustomInstructionsResponse: object({ total: { type: 'integer' }, page: { type: 'integer' }, pageSize: { type: 'integer' }, scan_window_days: { type: 'integer' }, scan_max_records: { type: 'integer' }, scope: { const: 'self' }, items: { type: 'array', items: { $ref: '#/components/schemas/UserCustomInstructionItem' } } }, ['total', 'page', 'pageSize', 'scan_window_days', 'scan_max_records', 'scope', 'items']),
    UserCustomInstructionDetail: object({ fingerprint: { type: 'string' }, file: { type: 'string' }, source: { type: 'string' }, content: { type: 'string' }, chars: { type: 'integer' }, occurrence_count: { type: 'integer' }, first_seen: { type: 'string', format: 'date-time' }, last_seen: { type: 'string', format: 'date-time' }, truncated: { type: 'boolean' }, positions: { type: 'array', items: { type: 'string' } }, recent_refs: { type: 'array', items: { type: 'object', properties: { record_id: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' }, model_id: nullableString, request_source: { type: 'string' } }, required: ['record_id', 'created_at', 'request_source'], additionalProperties: false } }, scope: { const: 'self' } }, ['fingerprint', 'file', 'source', 'content', 'chars', 'occurrence_count', 'first_seen', 'last_seen', 'truncated', 'positions', 'recent_refs', 'scope']),
    UserPluginPrefOptin: object({ optedIn: { type: 'boolean' } }, ['optedIn']),
    UserPluginPrefOptinUpdate: object({ success: { const: true }, optedIn: { type: 'boolean' } }, ['success', 'optedIn']),
    AgentImage: object({ id: { type: 'integer' }, model_id: { type: 'string' }, prompt: { type: 'string' }, size: { type: 'string' }, mime: { type: 'string' }, created_at: { type: 'string', format: 'date-time' }, url: { type: 'string' } }, ['id', 'model_id', 'prompt', 'size', 'mime', 'created_at', 'url']),
    AgentImageGenerated: { allOf: [{ $ref: '#/components/schemas/AgentImage' }], description: 'Generated image metadata; the response does not contain the image bytes.' },
    AgentAttachment: object({ id: { type: 'integer' }, source: { type: 'string', enum: ['upload', 'url'] }, kind: { type: 'string', enum: ['image', 'text'] }, filename: { type: 'string' }, mime: { type: 'string' }, bytes: { type: 'integer' }, chars: { type: 'integer' }, truncated: { type: 'boolean' }, url: nullableString, created_at: { type: 'string', format: 'date-time' } }, ['id', 'source', 'kind', 'filename', 'mime', 'bytes', 'chars', 'truncated', 'url', 'created_at']),
    AgentAttachmentUploadResponse: object({
      attachments: { type: 'array', items: { $ref: '#/components/schemas/AgentAttachment' } },
      errors: { type: 'array', items: { type: 'object', properties: { filename: { type: 'string' }, code: { type: 'string' }, error: { type: 'string' } }, required: ['filename', 'code', 'error'], additionalProperties: false } },
    }, ['attachments', 'errors']),
    AgentAttachmentUrlPreview: object({ attachment_id: { type: 'integer' }, final_url: { type: 'string', format: 'uri' }, title: { type: 'string' }, mime: { type: 'string' }, chars: { type: 'integer' }, truncated: { type: 'boolean' }, preview: { type: 'string' }, links: { type: 'array', items: { type: 'string', format: 'uri' } }, warnings: { type: 'array', items: { type: 'string' } }, trust: { const: 'untrusted' } }, ['attachment_id', 'final_url', 'title', 'mime', 'chars', 'truncated', 'preview', 'links', 'warnings', 'trust']),
    AgentAttachmentUrlResponse: object({ attachment: { anyOf: [{ $ref: '#/components/schemas/AgentAttachment' }, { type: 'null' }] }, preview: { $ref: '#/components/schemas/AgentAttachmentUrlPreview' } }, ['attachment', 'preview']),
    PolicyPage: object({ items: { type: 'array', items: {} }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, ['items', 'total', 'page', 'limit']),
    PolicyHit: object({ id: { type: ['integer', 'string'] }, policy_id: { type: ['integer', 'null'] }, policy_name: nullableString, policy_version: { type: ['integer', 'null'] }, effect: { type: 'string' }, action: { type: 'string' }, decision: { type: 'string' }, scope_type: nullableString, scope_id: { type: ['integer', 'null'] }, team_id: { type: ['integer', 'null'] }, user_id: { type: ['integer', 'null'] }, api_key_id: { type: ['integer', 'null'] }, request_source: nullableString, request_semantics: nullableString, protocol: nullableString, requested_model: nullableString, resolved_model: nullableString, provider_id: nullableString, ip: nullableString, user_agent: nullableString, method: nullableString, path: nullableString, status_code: { type: ['integer', 'null'] }, reason: nullableString, matched_conditions: { type: 'object', additionalProperties: true }, request_id: nullableString, eval_ms: { type: ['integer', 'null'] }, metadata: { type: 'object', additionalProperties: true }, created_at: { type: 'string', format: 'date-time' }, username: nullableString, team_name: nullableString }, ['id', 'effect', 'action', 'decision', 'matched_conditions', 'metadata', 'created_at']),
    PolicyLoginEvent: object({ id: { type: ['integer', 'string'] }, user_id: { type: ['integer', 'null'] }, method: nullableString, success: { type: 'boolean' }, ip: nullableString, user_agent: nullableString, mfa: { type: 'boolean' }, reason: nullableString, created_at: { type: 'string', format: 'date-time' }, username: nullableString }, ['id', 'success', 'mfa', 'created_at']),
    AdminModelBatchCountResponse: object({ success: { const: true }, updated: { type: 'integer' } }, ['success', 'updated']),
    AdminModelPriceBatchResponse: object({ success: { const: true }, updated: { type: 'integer' }, notFound: { type: 'array', items: { type: 'string' } } }, ['success', 'updated', 'notFound']),
    AdminModelTestResponse: object({ ok: { type: 'boolean' }, error: nullableString, model: nullableString, provider: nullableString, provider_id: nullableString, provider_url: nullableString, latency_ms: { type: 'number' }, tokens_per_second: { type: 'number' }, total_tokens: { type: 'integer' }, prompt_tokens: { type: 'integer' }, completion_tokens: { type: 'integer' }, content_preview: { type: 'string' }, cost: { type: 'number' } }, ['ok']),
    AdminModelTestBatchItem: object({ modelId: { type: 'string' }, ok: { type: 'boolean' }, error: nullableString, model: nullableString, provider: nullableString, provider_id: nullableString, provider_url: nullableString, latency_ms: { type: 'number' }, tokens_per_second: { type: 'number' }, total_tokens: { type: 'integer' }, prompt_tokens: { type: 'integer' }, completion_tokens: { type: 'integer' }, content_preview: { type: 'string' }, cost: { type: 'number' } }, ['modelId', 'ok']),
    AdminModelTestBatchResponse: object({ results: { type: 'array', items: { $ref: '#/components/schemas/AdminModelTestBatchItem' } } }, ['results']),
    ConversationListItem: object({ id: { type: 'integer' }, title: nullableString, model: nullableString, created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' } }, ['id', 'title', 'model', 'created_at', 'updated_at']),
    ConversationMessage: object({ role: { type: 'string' }, content: { type: 'string' }, reasoning: nullableString, meta: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'array', items: {} }, { type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] } }, ['role', 'content', 'reasoning', 'meta']),
    ConversationDetail: object({ id: { type: 'integer' }, user_id: { type: 'integer' }, title: nullableString, model: nullableString, system_prompt: nullableString, temperature: { type: 'number' }, max_tokens: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' }, messages: { type: 'array', items: { $ref: '#/components/schemas/ConversationMessage' } } }, ['id', 'user_id', 'title', 'model', 'system_prompt', 'temperature', 'max_tokens', 'created_at', 'updated_at', 'messages']),
    UserSessionSummaryResponse: object({ sessionKey: { type: 'string' }, summary: nullableString, createdAt: { type: ['string', 'null'], format: 'date-time' } }, ['sessionKey', 'summary', 'createdAt']),
    UserSessionSearchPreview: object({ ts: { type: 'string', format: 'date-time' }, excerpt: { type: 'string' } }, ['ts', 'excerpt']),
    UserSessionSearchResult: object({ sessionKey: { type: 'string' }, harness: { type: 'string' }, matchCount: { type: 'integer' }, firstSeen: { type: 'string', format: 'date-time' }, lastSeen: { type: 'string', format: 'date-time' }, previews: { type: 'array', items: { $ref: '#/components/schemas/UserSessionSearchPreview' } } }, ['sessionKey', 'harness', 'matchCount', 'firstSeen', 'lastSeen', 'previews']),
    UserSessionSearchResponse: object({ q: { type: 'string' }, days: { type: 'integer' }, totalSessions: { type: 'integer' }, results: { type: 'array', items: { $ref: '#/components/schemas/UserSessionSearchResult' } } }, ['q', 'days', 'totalSessions', 'results']),
    UserSessionListItem: object({ sessionKey: { type: 'string' }, harness: { type: 'string' }, firstSeen: { type: 'string', format: 'date-time' }, lastSeen: { type: 'string', format: 'date-time' }, requestCount: { type: 'integer' }, totalTokens: { type: 'integer' }, totalCachedTokens: { type: 'integer' }, models: { type: 'array', items: { type: 'string' } }, toolCallCount: { type: 'integer' }, lastToolName: nullableString, cwd: nullableString, summary: nullableString, lastMessagePreview: nullableString, pressureLevel: { type: 'string' }, summaryCreatedAt: { type: ['string', 'null'], format: 'date-time' } }, ['sessionKey', 'harness', 'firstSeen', 'lastSeen', 'requestCount', 'totalTokens', 'totalCachedTokens', 'models', 'toolCallCount', 'lastToolName', 'cwd', 'summary', 'lastMessagePreview', 'pressureLevel', 'summaryCreatedAt']),
    UserSessionListResponse: object({ days: { type: 'integer' }, page: { type: 'integer' }, pageSize: { type: 'integer' }, total: { type: 'integer' }, items: { type: 'array', items: { $ref: '#/components/schemas/UserSessionListItem' } } }, ['days', 'page', 'pageSize', 'total', 'items']),
    UserRedeemResponse: object({ success: { const: true }, amount: { type: 'number' }, balance: { type: 'number' }, refund_balance: { type: 'number' }, refundable: { type: 'boolean' } }, ['success', 'amount', 'balance', 'refund_balance', 'refundable']),
    AdminUserRefundDeduction: object({ code: { type: 'string' }, fee_rate: { type: 'number' }, deducted: { type: 'number' }, grossDeducted: { type: 'number' } }, ['code', 'fee_rate', 'deducted', 'grossDeducted']),
    AdminUserRefundResponse: object({ success: { const: true }, deductions: { type: 'array', items: { $ref: '#/components/schemas/AdminUserRefundDeduction' } }, actualRefundAmount: { type: 'number' }, grossDeducted: { type: 'number' }, newRefundBalance: { type: 'number' } }, ['success', 'deductions', 'actualRefundAmount', 'grossDeducted', 'newRefundBalance']),
    UserTraceSession: object({ id: { type: 'integer' }, public_id: { type: 'string' }, user_id: { type: ['integer', 'null'] }, api_key_id: { type: ['integer', 'null'] }, api_key_name: nullableString, request_source: nullableString, user_agent: nullableString, logical_session_key: nullableString, client_session_id: nullableString, parent_session_key: nullableString, session_id_source: nullableString, session_confidence: nullableString, status: { type: 'string' }, started_at: { type: 'string', format: 'date-time' }, ended_at: { type: ['string', 'null'], format: 'date-time' }, viewed_at: { type: ['string', 'null'], format: 'date-time' }, summary: { type: 'object', additionalProperties: true } }, ['id', 'public_id', 'user_id', 'api_key_id', 'request_source', 'user_agent', 'logical_session_key', 'client_session_id', 'parent_session_key', 'session_id_source', 'session_confidence', 'status', 'started_at', 'ended_at', 'viewed_at', 'summary']),
    UserTraceEvent: object({ id: { type: 'integer' }, session_id: { type: 'integer' }, usage_record_id: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' }, ok: { type: 'boolean' }, http_status: { type: ['integer', 'null'] }, error: nullableString, request_type: nullableString, request_source: nullableString, user_agent: nullableString, ip_address: nullableString, model_id: nullableString, provider_id: nullableString, tokens_used: { type: ['integer', 'null'] }, prompt_tokens: { type: ['integer', 'null'] }, completion_tokens: { type: ['integer', 'null'] }, cached_tokens: { type: ['integer', 'null'] }, weighted_tokens: { type: ['integer', 'null'] }, cost: { type: ['number', 'string', 'null'] }, latency_ms: { type: ['integer', 'null'] }, messages: { anyOf: [{ type: 'array', items: {} }, { type: 'object', additionalProperties: true }, { type: 'null' }] }, response: nullableString, reasoning_content: nullableString, request_params: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'array', items: {} }, { type: 'null' }] }, finish_reason: nullableString, logical_session_key: nullableString, client_session_id: nullableString, parent_session_key: nullableString, session_id_source: nullableString, session_confidence: nullableString, requested_model: nullableString, resolved_model: nullableString, response_model: nullableString, semantics: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] } }, ['id', 'session_id', 'usage_record_id', 'created_at', 'ok', 'http_status', 'error', 'request_type', 'request_source', 'user_agent', 'ip_address', 'model_id', 'provider_id', 'tokens_used', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'weighted_tokens', 'cost', 'latency_ms', 'messages', 'response', 'reasoning_content', 'request_params', 'finish_reason', 'logical_session_key', 'client_session_id', 'parent_session_key', 'session_id_source', 'session_confidence']),
    UserTraceSessionDetailResponse: object({ session: { $ref: '#/components/schemas/UserTraceSession' }, events: { type: 'array', items: { $ref: '#/components/schemas/UserTraceEvent' } } }, ['session', 'events']),
    SessionDetailEvent: { oneOf: [
      object({ type: { const: 'text' }, role: { type: 'string' }, text: { type: 'string' }, truncated: { type: 'boolean' }, attachments: { type: 'array', items: {} } }, ['type', 'role', 'text']),
      object({ type: { const: 'thinking' }, preview: { type: 'string' }, truncated: { type: 'boolean' } }, ['type', 'preview']),
      object({ type: { const: 'tool_call' }, name: { type: 'string' }, argsPreview: { type: 'string' }, argsObj: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'array', items: {} }, { type: 'null' }] } }, ['type', 'name', 'argsPreview']),
      object({ type: { const: 'tool_result' }, toolCallId: nullableString, name: nullableString, content: { type: 'string' }, isError: { type: 'boolean' } }, ['type', 'content']),
    ] },
    SessionDetailRecord: object({ id: { type: ['integer', 'string'] }, ts: { type: 'string', format: 'date-time' }, model: nullableString, requested_model: nullableString, resolved_model: nullableString, response_model: nullableString, modelIdentities: { type: 'array', items: {} }, tokens: { type: 'integer' }, cachedTokens: { type: 'integer' }, latencyMs: { type: ['integer', 'null'] }, harness: { type: 'string' }, eventsCount: { type: 'integer' }, userFingerprint: nullableString, events: { type: 'array', items: { $ref: '#/components/schemas/SessionDetailEvent' } }, eventsTruncated: { type: 'boolean' }, origCtxMsgs: { type: ['integer', 'null'] }, origCtxBytes: { type: ['integer', 'null'] }, repeatCount: { type: 'integer' } }, ['id', 'ts', 'model', 'tokens', 'cachedTokens', 'latencyMs', 'harness', 'eventsCount', 'userFingerprint', 'events', 'eventsTruncated']),
    UserSessionDetailCursor: object({ beforeCreatedAt: { type: 'string', format: 'date-time' }, beforeId: { type: 'integer' } }, ['beforeCreatedAt', 'beforeId']),
    UserSessionDetailResponse: object({ sessionKey: { type: 'string' }, page: { type: 'integer' }, pageSize: { type: 'integer' }, total: { type: 'integer' }, records: { type: 'array', items: { $ref: '#/components/schemas/SessionDetailRecord' } }, nextCursor: { anyOf: [{ $ref: '#/components/schemas/UserSessionDetailCursor' }, { type: 'null' }] } }, ['sessionKey', 'page', 'pageSize', 'total', 'records']),
    ModelTraceCandidate: object({ id: { type: 'string' }, name: { type: 'string' }, family: { type: 'string' } }, ['id', 'name', 'family']),
    ModelTraceBankResponse: object({ schema: { type: 'string' }, source_commit: { type: 'string' }, algorithm_version: { type: 'string' }, bank_hash: { type: 'string' }, detector_hash: { type: 'string' }, files: { type: 'object', additionalProperties: true }, version: { type: 'string' }, bank_version: { type: 'string' }, candidates: { type: 'array', items: { $ref: '#/components/schemas/ModelTraceCandidate' } }, notice: { type: 'string' } }, ['algorithm_version', 'bank_hash', 'version', 'bank_version', 'candidates', 'notice']),
    ModelTraceTargetKey: object({ id: { type: 'string' }, key_id: { type: 'string' }, label: { type: 'string' }, enabled: { type: 'boolean' } }, ['id', 'key_id', 'label', 'enabled']),
    ModelTraceTarget: object({ model_id: { type: 'string' }, model_name: { type: 'string' }, provider_id: { type: 'string' }, provider_name: { type: 'string' }, protocol: { type: 'string' }, keys: { type: 'array', items: { $ref: '#/components/schemas/ModelTraceTargetKey' } }, budget: { type: 'integer' }, max_output_tokens: { type: 'integer' }, max_input_tokens: { type: 'integer' }, timeout_ms: { type: 'integer' }, estimated_max_points_per_probe: { type: 'number' } }, ['model_id', 'model_name', 'provider_id', 'provider_name', 'protocol', 'keys', 'budget', 'max_output_tokens', 'max_input_tokens', 'timeout_ms', 'estimated_max_points_per_probe']),
    ModelTraceTargetListResponse: object({ targets: { type: 'array', items: { $ref: '#/components/schemas/ModelTraceTarget' } } }, ['targets']),
    ModelTraceJobTarget: object({ model_id: { type: 'string' }, model_name: { type: 'string' }, upstream_model_id: { type: 'string' }, provider_id: { type: 'string' }, provider_name: { type: 'string' }, key_id: { type: 'string' }, key_label: { type: 'string' }, protocol: { type: 'string' }, model_multiplier: { type: 'number' }, configuration_hash: { type: 'string' }, path: { const: 'provider_direct' }, max_output_tokens: { type: 'integer' }, timeout_ms: { type: 'integer' } }, ['model_id', 'model_name', 'upstream_model_id', 'provider_id', 'provider_name', 'key_id', 'key_label', 'protocol', 'model_multiplier', 'configuration_hash', 'path', 'max_output_tokens', 'timeout_ms']),
    ModelTraceJobProbe: object({ ordinal: { type: 'integer' }, status: { type: 'string' }, sent: { type: 'boolean' }, valid: { type: ['boolean', 'null'] }, number_count: { type: 'integer' }, expected_count: { type: 'integer' }, cost: { type: ['number', 'null'] }, total_tokens: { type: 'integer' }, usage_unknown: { type: 'boolean' }, response_model: nullableString, error: nullableString }, ['ordinal', 'status', 'sent', 'valid', 'number_count', 'expected_count', 'cost', 'total_tokens', 'usage_unknown', 'response_model', 'error']),
    ModelTraceJob: object({ id: { type: 'string', format: 'uuid' }, status: { type: 'string', enum: ['pending', 'running', 'completed', 'failed', 'canceled', 'interrupted'] }, target: { $ref: '#/components/schemas/ModelTraceJobTarget' }, attempted: { type: 'integer' }, valid_outputs: { type: 'integer' }, probes: { type: 'array', items: { $ref: '#/components/schemas/ModelTraceJobProbe' } }, result: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] }, cost: { type: 'number' }, total_tokens: { type: 'integer' }, usage_unknown: { type: 'boolean' }, error: nullableString, created_at: { type: 'string', format: 'date-time' }, parent_job_id: { type: ['string', 'null'], format: 'uuid' }, version: { type: 'object', additionalProperties: true } }, ['id', 'status', 'target', 'attempted', 'valid_outputs', 'probes', 'result', 'cost', 'total_tokens', 'usage_unknown', 'error', 'created_at', 'parent_job_id', 'version']),
    ModelTraceJobResponse: object({ job: { $ref: '#/components/schemas/ModelTraceJob' } }, ['job']),
    ModelTraceJobListResponse: object({ jobs: { type: 'array', items: { $ref: '#/components/schemas/ModelTraceJob' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, ['jobs', 'total', 'page', 'limit']),
    AdminModelReferencePricePreviewItem: object({ id: { type: 'string' }, name: { type: 'string' }, current_input: { type: 'number' }, current_output: { type: 'number' }, current_cached_output: { type: 'number' }, ref_input: { type: 'number' }, ref_output: { type: 'number' }, ref_cached_output: { type: 'number' }, new_input: { type: ['number', 'null'] }, new_output: { type: ['number', 'null'] }, new_cached_output: { type: ['number', 'null'] } }, ['id', 'name', 'current_input', 'current_output', 'current_cached_output', 'ref_input', 'ref_output', 'ref_cached_output', 'new_input', 'new_output', 'new_cached_output']),
    AdminModelLibraryTag: object({ id: { type: 'integer' }, name: { type: 'string' }, color: { type: 'string' } }, ['id', 'name', 'color']),
    AdminModelLibraryProvider: object({ id: { type: 'string' }, name: { type: 'string' }, format: nullableString, tags: { type: 'array', items: { $ref: '#/components/schemas/AdminModelLibraryTag' } }, provider_enabled: { type: 'boolean' }, created_at: { type: 'string', format: 'date-time' }, model_count: { type: 'integer' }, system_enabled_count: { type: 'integer' }, team_enabled_count: { type: ['integer', 'null'] }, available_count: { type: 'integer' }, test_pass_count: { type: 'integer' }, test_fail_count: { type: 'integer' }, test_untested_count: { type: 'integer' } }, ['id', 'name', 'tags', 'provider_enabled', 'model_count', 'system_enabled_count', 'team_enabled_count', 'available_count', 'test_pass_count', 'test_fail_count', 'test_untested_count']),
    AdminModelLibraryModel: object({ model_id: { type: 'string' }, name: { type: 'string' }, provider_id: { type: 'string' }, provider_name: { type: 'string' }, upstream_model_id: nullableString, alias: nullableString, series: nullableString, description: nullableString, icon_url: nullableString, input_price_per_1k_tokens: {}, output_price_per_1k_tokens: {}, model_multiplier: {}, rate_limit_rpm: { type: 'integer' }, rate_limit_tpm: { type: 'integer' }, effective_available: { type: 'boolean' }, created_at: { type: 'string', format: 'date-time' }, system_enabled: { type: 'boolean' }, provider_enabled: { type: 'boolean' }, team_enabled: { type: ['boolean', 'null'] }, test_ok: { type: ['boolean', 'null'] }, test_latency_ms: { type: ['number', 'null'] }, test_tokens_per_second: { type: ['number', 'null'] }, test_error: nullableString, test_tested_at: nullableString }, ['model_id', 'name', 'provider_id', 'provider_name', 'effective_available', 'system_enabled', 'provider_enabled', 'team_enabled', 'test_ok']),
    AdminModelLibraryStats: object({ model_count: { type: 'integer' }, system_enabled_count: { type: 'integer' }, team_enabled_count: { type: ['integer', 'null'] }, available_count: { type: 'integer' }, provider_count: { type: 'integer' } }, ['model_count', 'system_enabled_count', 'team_enabled_count', 'available_count', 'provider_count']),
    AuthStatusResponse: object({ auth: { type: 'object', additionalProperties: true }, authMode: { type: 'string' }, passportOrigin: { type: 'string' }, passportConfigured: { type: 'boolean' }, passportConfigurationError: { type: 'string' }, feishuEnabled: { type: 'boolean' } }, ['auth', 'authMode', 'passportConfigured', 'feishuEnabled']),
    AuthSessionUser: object({ id: { type: 'integer' }, username: { type: 'string' }, email: nullableString, avatar: nullableString, isAdmin: { type: 'boolean' }, balance: { type: 'number' }, refund_balance: { type: 'number' }, api_signature_enabled: { type: 'boolean' }, api_signature_template: { type: 'string' }, needsPasswordSetup: { type: 'boolean' }, suspended: { type: 'boolean' }, suspended_until: nullableString, suspended_reason: { type: 'string' }, suspended_scope: { type: 'string' }, policy_bypass: { type: 'boolean' }, policy_bypass_until: nullableString }, ['id', 'username', 'isAdmin', 'balance', 'refund_balance']),
    AuthPasswordMutationResponse: object({ success: { type: 'boolean' }, message: { type: 'string' } }, ['message']),
    FeishuStatusResponse: object({ enabled: { type: 'boolean' } }, ['enabled']),
    FeishuPendingResponse: object({ feishuName: { type: 'string' }, existingUsername: { type: 'string' }, requiresTwoFactor: { type: 'boolean' } }, ['feishuName', 'existingUsername', 'requiresTwoFactor']),
    PassportRedirectUriResponse: object({ redirectUri: { type: 'string' }, requiresConfirmation: { type: 'boolean' }, error: { type: 'string' } }, []),
    FusionConfig: object({ id: { type: 'integer' }, name: { type: 'string' }, description: { type: 'string' }, panel_models: { type: 'array', items: { type: 'string' } }, judge_model_id: { type: 'string' }, outer_model_id: { type: 'string' }, enabled: { type: 'boolean' }, is_default: { type: 'boolean' }, max_panel_count: { type: 'integer' }, temperature: { type: 'number' }, max_tokens: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' } }, ['id', 'name', 'panel_models', 'judge_model_id', 'outer_model_id']),
    FusionUsageRecord: object({ id: { type: 'integer' }, user_id: { type: 'integer' }, api_key_id: { type: ['integer', 'null'] }, config_id: { type: ['integer', 'null'] }, panel_results: { type: 'array', items: {} }, judge_result: {}, final_content: nullableString, total_tokens: { type: 'integer' }, total_cost: { type: 'number' }, latency_ms: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' }, username: nullableString, config_name: nullableString }, ['id', 'user_id', 'panel_results', 'total_tokens', 'total_cost', 'created_at']),
    FusionUsageStats: object({ total_requests: { type: ['integer', 'string'] }, total_tokens: { type: ['integer', 'string', 'null'] }, total_cost: { type: ['number', 'string', 'null'] }, avg_latency: { type: ['number', 'string', 'null'] }, unique_users: { type: ['integer', 'string'] } }, ['total_requests', 'total_tokens', 'total_cost', 'avg_latency', 'unique_users']),
    ProviderPingEndpointResult: object({ url: { type: 'string' }, format: { type: 'string' }, label: { type: 'string' }, primary: { type: 'boolean' }, ok: { type: 'boolean' }, latency_ms: { type: ['number', 'null'] }, error: { type: 'string' }, note: { type: 'string' } }, ['url', 'ok']),
    ProviderPingResponse: object({ ok: { type: 'boolean' }, latency_ms: { type: ['number', 'null'] }, url: { type: 'string' }, error: { type: 'string' }, note: { type: 'string' }, endpoint_results: { type: 'array', items: { $ref: '#/components/schemas/ProviderPingEndpointResult' } } }, ['ok', 'latency_ms']),
    ProviderSyncModel: object({ id: { type: 'string' }, upstream_model_id: { type: 'string' } }, ['id', 'upstream_model_id']),
    ProviderModelSyncResponse: object({ success: { const: true }, added: { type: 'integer' }, enabled: { type: 'integer' }, disabled: { type: 'integer' }, addedModels: { type: 'array', items: { $ref: '#/components/schemas/ProviderSyncModel' } }, selectedModels: { type: 'array', items: { $ref: '#/components/schemas/ProviderSyncModel' } } }, ['success', 'added', 'enabled', 'disabled', 'addedModels', 'selectedModels']),
    ProviderCleanupStaleResponse: object({ success: { const: true }, deleted: { type: 'integer' }, provider_id: { type: 'string' }, provider_name: { type: 'string' }, upstreamCount: { type: 'integer' }, deletedIds: { type: 'array', items: { type: 'string' } }, message: { type: 'string' } }, ['success', 'deleted', 'provider_id', 'provider_name', 'upstreamCount']),
    ProviderProxyEntry: object({ id: { type: 'string' }, url: { type: 'string' }, enabled: { type: 'boolean' } }, ['id', 'url']),
    ProviderTag: object({ id: { type: 'integer' }, name: { type: 'string' }, color: { type: 'string' }, sort_order: { type: 'integer' } }, ['id', 'name', 'color']),
    ProviderQuotaCheckResponse: object({ success: { const: true }, provider: object({ id: { type: 'string' }, name: { type: 'string' } }, ['id', 'name']), quota: {}, keys: { type: 'array', items: {} }, keyCount: { type: 'integer' }, aggregated: {}, history: { type: 'object', additionalProperties: true } }, ['success', 'provider', 'quota', 'keys', 'keyCount', 'aggregated', 'history']),
    ProviderFetchModelsResponse: object({ models: { type: 'array', items: { type: 'object', additionalProperties: true } }, existingIds: { type: 'array', items: { type: 'string' } }, existingModels: { type: 'array', items: { type: 'object', additionalProperties: true } }, existingById: { type: 'object', additionalProperties: true }, provider_name: { type: 'string' }, debug: { type: 'object', additionalProperties: true } }, ['models', 'existingIds', 'existingModels', 'existingById', 'provider_name', 'debug']),
    ProviderCleanupAllResponse: object({ success: { const: true }, deleted: { type: 'integer' }, providerCount: { type: 'integer' }, successProviders: { type: 'integer' }, skippedProviders: { type: 'integer' }, details: { type: 'array', items: { type: 'object', additionalProperties: true } } }, ['success', 'deleted', 'providerCount', 'successProviders', 'skippedProviders', 'details']),
    ProviderRefreshStatus: object({ providerId: { type: 'string' }, providerName: { type: 'string' }, hasKey: { type: 'boolean' }, expiresAt: { type: ['string', 'null'] }, lastRefreshAt: { type: ['string', 'null'] }, lastError: { type: ['string', 'null'] }, refreshInterval: { type: 'integer' }, isExpired: { type: 'boolean' } }, ['providerId', 'providerName', 'hasKey', 'expiresAt', 'lastRefreshAt', 'lastError', 'refreshInterval', 'isExpired']),
    ProviderAdminKeyEntry: object({ key: { type: 'string' }, weight: { type: 'number' }, enabled: { type: 'boolean' }, label: { type: 'string' } }, ['key', 'weight', 'enabled', 'label']),
    ProviderAdminEndpoint: object({ url: { type: 'string' }, format: { type: 'string' }, enabled: { type: 'boolean' }, label: { type: 'string' } }, ['url', 'format', 'enabled', 'label']),
    ProviderAdminDetail: {
      type: 'object',
      properties: {
        id: { type: 'string' }, name: { type: 'string' }, base_url: { type: 'string' }, api_key: { type: 'string' }, api_keys: { type: 'array', items: { $ref: '#/components/schemas/ProviderAdminKeyEntry' } },
        api_key_select_mode: { enum: ['order', 'weight'] }, api_key_count: { type: 'integer' }, has_api_key: { type: 'boolean' }, has_cpa_management_key: { type: 'boolean' },
        endpoints: { type: 'array', items: { $ref: '#/components/schemas/ProviderAdminEndpoint' } }, endpoint_count: { type: 'integer' }, tags: { type: 'array', items: { $ref: '#/components/schemas/ProviderTag' } },
      },
      required: ['id', 'name', 'api_key', 'api_keys', 'api_key_select_mode', 'api_key_count', 'has_api_key', 'has_cpa_management_key', 'endpoints', 'endpoint_count', 'tags'],
      additionalProperties: true,
      description: 'Administrative provider detail response. API keys are intentionally returned in plaintext to authorized provider managers; cpa_management_key is omitted and represented by has_cpa_management_key.',
    },
    PolicyConflict: object({ severity: { const: 'warning' }, type: { const: 'deny_allow_overlap' }, dimension: { type: 'array', items: { type: 'string' } }, a: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, effect: { type: 'string' }, action: { type: 'string' }, priority: { type: 'integer' } }, required: ['id', 'name', 'effect', 'action', 'priority'], additionalProperties: false }, b: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, effect: { type: 'string' }, action: { type: 'string' }, priority: { type: 'integer' } }, required: ['id', 'name', 'effect', 'action', 'priority'], additionalProperties: false }, message: { type: 'string' } }, ['severity', 'type', 'dimension', 'a', 'b', 'message']),
    PolicyHealthItem: object({ id: { type: 'integer' }, name: { type: 'string' }, scope_type: { type: 'string' }, scope_id: { type: ['integer', 'null'] }, ends_at: nullableString, enabled: { type: 'boolean' }, hits_30d: { type: 'integer' }, orphan_team: { type: 'boolean' }, orphan_member: { type: 'boolean' } }, ['id', 'name', 'scope_type', 'scope_id', 'enabled', 'hits_30d', 'orphan_team', 'orphan_member']),
    PolicySimulationExample: object({ user_id: { type: ['integer', 'null'] }, team_id: { type: ['integer', 'null'] }, client: { type: 'string' }, model: { type: 'string' }, ip: { type: 'string' }, at: { type: 'string' }, reasons: { type: 'array', items: { type: 'string' } } }, ['user_id', 'team_id', 'client', 'model', 'ip', 'at', 'reasons']),
    PolicySimulationResponse: object({ policy: object({ id: { type: 'integer' }, name: { type: 'string' } }, ['id', 'name']), total: { type: 'integer' }, matched: { type: 'integer' }, match_rate: { type: 'number' }, examples: { type: 'array', items: { $ref: '#/components/schemas/PolicySimulationExample' } } }, ['total', 'matched', 'match_rate', 'examples']),
    PolicyReportSummary: object({ hits: { type: 'integer' }, blocked: { type: 'integer' }, members: { type: 'integer' }, policies: { type: 'integer' } }, ['hits', 'blocked', 'members', 'policies']),
    PolicyReport: object({ generated_at: { type: 'string', format: 'date-time' }, range: object({ from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' } }, ['from', 'to']), summary: { $ref: '#/components/schemas/PolicyReportSummary' }, top_policies: { type: 'array', items: { type: 'object', additionalProperties: true } }, top_clients: { type: 'array', items: { type: 'object', additionalProperties: true } }, exemptions: { type: 'object', additionalProperties: { type: 'integer' } }, appeals: { type: 'array', items: { type: 'object', additionalProperties: true } }, approvals: { type: 'array', items: { type: 'object', additionalProperties: true } }, logins: { type: 'object', additionalProperties: { type: 'integer' } } }, ['generated_at', 'range', 'summary', 'top_policies', 'top_clients', 'exemptions', 'appeals', 'approvals', 'logins']),
    PolicyAnalytics: object({ range: object({ from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' } }, ['from', 'to']), groupBy: { type: 'string' }, totals: object({ hits: { type: 'integer' }, blocked: { type: 'integer' }, members: { type: 'integer' }, avg_eval_ms: { type: 'number' } }, ['hits', 'blocked', 'members', 'avg_eval_ms']), rows: { type: 'array', items: { type: 'object', additionalProperties: true } }, series: { type: 'array', items: { type: 'object', properties: { bucket: { type: 'string', format: 'date-time' }, hits: { type: 'integer' }, blocked: { type: 'integer' } }, required: ['bucket', 'hits', 'blocked'], additionalProperties: false } } }, ['range', 'groupBy', 'totals', 'rows', 'series']),
    PolicyImportResult: object({ index: { type: 'integer' }, name: { type: 'string' }, ok: { type: 'boolean' }, id: { type: 'integer' }, skipped: { type: 'boolean' }, error: { type: 'string' }, details: { type: 'array', items: { type: 'object', additionalProperties: true } } }, ['index', 'name', 'ok']),
    AdminAuditLog: object({ id: { type: ['integer', 'string'] }, user_id: { type: ['integer', 'null'] }, username: nullableString, is_admin: { type: 'boolean' }, action: { type: 'string' }, resource_type: nullableString, resource_id: { type: ['integer', 'string', 'null'] }, description: { type: 'string' }, details: {}, ip_address: nullableString, user_agent: nullableString, status: { type: 'integer' }, duration_ms: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' } }, ['id', 'is_admin', 'action', 'description', 'created_at']),
    AdminErrorLog: object({ id: { type: ['integer', 'string'] }, user_id: { type: ['integer', 'null'] }, api_key_id: { type: ['integer', 'null'] }, model_id: nullableString, provider_id: nullableString, request_type: nullableString, status_code: { type: 'integer' }, error_type: nullableString, error_message: { type: 'string' }, error_body: nullableString, latency_ms: { type: ['integer', 'null'] }, ip_address: nullableString, is_final: { type: 'boolean' }, created_at: { type: 'string', format: 'date-time' }, username: nullableString, key_prefix: nullableString, key_name: nullableString, series: nullableString, model_name: nullableString, upstream_model_id: nullableString, provider_name: nullableString }, ['id', 'status_code', 'error_message', 'is_final', 'created_at']),
    FeishuAdminConfig: object({ enabled: { type: 'boolean' }, appId: { type: 'string' }, appSecret: { type: 'string' }, hasAppSecret: { type: 'boolean' }, tenantKey: { type: 'string' }, redirectUri: { type: 'string' }, source: { type: 'string' } }, ['enabled', 'appId', 'appSecret', 'hasAppSecret', 'tenantKey', 'redirectUri', 'source']),
    UserLibraryTestSummary: object({ total: { type: 'integer' }, tested: { type: 'integer' }, success: { type: 'integer' }, failed: { type: 'integer' }, untested: { type: 'integer' }, avg_latency_ms: { type: ['integer', 'null'] }, avg_tokens_per_second: { type: ['number', 'null'] }, latest_tested_at: nullableString }, ['total', 'tested', 'success', 'failed', 'untested', 'avg_latency_ms', 'avg_tokens_per_second', 'latest_tested_at']),
    UserLibraryProviderTag: object({ id: { type: 'integer' }, name: { type: 'string' }, color: { type: 'string' } }, ['id', 'name', 'color']),
    UserLibraryProvider: object({ provider_id: { type: 'string' }, provider_name: { type: 'string' }, provider_notes: { type: 'string' }, provider_enabled: { type: 'boolean' }, is_hidden: { type: 'boolean' }, model_count: { type: 'integer' }, visible_model_count: { type: 'integer' }, hidden_model_count: { type: 'integer' }, series_count: { type: 'integer' }, custom_order: { type: 'boolean' }, test_summary: { $ref: '#/components/schemas/UserLibraryTestSummary' }, models: { type: 'array', items: {} }, models_loaded: { type: 'boolean' }, tags: { type: 'array', items: { $ref: '#/components/schemas/UserLibraryProviderTag' } } }, ['provider_id', 'provider_name', 'provider_notes', 'provider_enabled', 'is_hidden', 'model_count', 'visible_model_count', 'hidden_model_count', 'series_count', 'custom_order', 'test_summary', 'models', 'models_loaded', 'tags']),
    UserLibraryTeam: object({ team_id: { type: 'integer' }, team_name: { type: 'string' }, team_description: { type: 'string' }, is_personal: { type: 'boolean' }, is_default: { type: 'boolean' }, custom_order: { type: 'boolean' }, providers: { type: 'array', items: { $ref: '#/components/schemas/UserLibraryProvider' } } }, ['team_id', 'team_name', 'team_description', 'is_personal', 'is_default', 'custom_order', 'providers']),
    UserLibraryModel: object({ model_id: { type: 'string' }, name: { type: 'string' }, alias: nullableString, series: nullableString, description: nullableString, input_price_per_1k_tokens: {}, output_price_per_1k_tokens: {}, cached_output_price_per_1k_tokens: {}, reference_input_price_per_1k_tokens: {}, reference_output_price_per_1k_tokens: {}, rate_limit_rpm: { type: 'integer' }, rate_limit_tpm: { type: 'integer' }, icon_url: nullableString, series_icon_url: nullableString, created_by: { type: ['integer', 'null'] }, enabled: { type: 'boolean' }, billing_mode: { type: 'string' }, model_multiplier: {}, completion_multiplier: {}, thinking_model_id: nullableString, non_thinking_model_id: nullableString, upstream_model_id: { type: 'string' }, provider_id: { type: 'string' }, provider_name: { type: 'string' }, provider_notes: { type: 'string' }, provider_enabled: { type: 'boolean' }, team_id: { type: 'integer' }, team_name: { type: 'string' }, is_personal: { type: 'boolean' }, is_default: { type: 'boolean' }, is_hidden: { type: 'boolean' }, is_starred: { type: 'boolean' }, starred_at: nullableString, test_ok: { type: ['boolean', 'null'] }, test_latency_ms: { type: ['number', 'null'] }, test_tokens_per_second: { type: ['number', 'null'] }, test_total_tokens: { type: ['integer', 'null'] }, test_error: nullableString, test_tested_at: nullableString }, ['model_id', 'name', 'provider_id', 'provider_name', 'provider_enabled', 'team_id', 'team_name', 'is_hidden', 'is_starred']),
    UserLibraryPagination: object({ page: { type: 'integer' }, limit: { type: 'integer' }, total: { type: 'integer' }, total_pages: { type: 'integer' }, has_prev: { type: 'boolean' }, has_next: { type: 'boolean' } }, ['page', 'limit', 'total', 'total_pages', 'has_prev', 'has_next']),
    CacheResetResponse: object({ success: { type: 'boolean' }, message: { type: 'string' } }),
    DatabaseStatsTable: object({
      schema: { type: 'string' }, name: { type: 'string' }, size_bytes: { type: 'integer' }, estimated_rows: { type: 'integer' },
    }, ['schema', 'name', 'size_bytes', 'estimated_rows']),
    DatabaseStatsResponse: object({
      name: { type: 'string' }, size_bytes: { type: 'integer' },
      tables: { type: 'array', items: { $ref: '#/components/schemas/DatabaseStatsTable' } },
      connections: object({ active: { type: 'integer' }, max: { type: 'integer' } }, ['active', 'max']),
      updated_at: { type: 'string', format: 'date-time' },
    }, ['name', 'size_bytes', 'tables', 'connections', 'updated_at']),
    OAuthAuthorizationServerMetadata: object({
      issuer: { type: 'string', format: 'uri' }, authorization_endpoint: { type: 'string', format: 'uri' },
      token_endpoint: { type: 'string', format: 'uri' }, device_authorization_endpoint: { type: 'string', format: 'uri' },
      response_types_supported: { type: 'array', items: { type: 'string' } },
      grant_types_supported: { type: 'array', items: { type: 'string' } },
      code_challenge_methods_supported: { type: 'array', items: { type: 'string' } },
      token_endpoint_auth_methods_supported: { type: 'array', items: { type: 'string' } },
      scopes_supported: { type: 'array', items: { type: 'string' } },
    }, ['issuer', 'authorization_endpoint', 'token_endpoint', 'device_authorization_endpoint', 'response_types_supported', 'grant_types_supported', 'code_challenge_methods_supported', 'token_endpoint_auth_methods_supported', 'scopes_supported']),
    OAuthDeviceCodeResponse: object({
      device_code: { type: 'string' }, user_code: { type: 'string' }, verification_uri: { type: 'string', format: 'uri' },
      verification_uri_complete: { type: 'string', format: 'uri' }, expires_in: { type: 'integer' }, interval: { type: 'integer' },
    }, ['device_code', 'user_code', 'verification_uri', 'verification_uri_complete', 'expires_in', 'interval']),
    OAuthAuthorization: object({
      id: { type: 'integer' }, client_id: { type: 'string' }, client_name: { type: 'string' }, scope: { type: 'string' },
      api_key_id: { type: ['integer', 'null'] }, api_key_name: { type: 'string' }, authorized_at: { type: 'string', format: 'date-time' },
      last_used_at: { type: ['string', 'null'], format: 'date-time' }, expires_at: { type: ['string', 'null'], format: 'date-time' }, expired: { type: 'boolean' },
    }, ['id', 'client_id', 'client_name', 'scope', 'api_key_id', 'api_key_name', 'authorized_at', 'last_used_at', 'expires_at', 'expired']),
    InteractionRecord: { type: 'object', properties: {
      id: { type: 'string' }, object: { const: 'interaction' }, status: { type: 'string' }, created: { type: 'string', format: 'date-time' },
      updated: { type: 'string', format: 'date-time' }, model: { type: 'string' }, steps: { type: 'array', items: { type: 'object', additionalProperties: true } },
      usage: { type: 'object', additionalProperties: true }, previous_interaction_id: { type: 'string' },
    }, required: ['id', 'object', 'status', 'created', 'updated', 'model', 'steps'], additionalProperties: false },
    InteractionMutationResponse: { type: 'object', additionalProperties: false },
    OAuthDesktopSessionResponse: object({ ok: { const: true } }, ['ok']),
    OAuthRevokeResponse: { oneOf: [
      object({ ok: { const: true } }, ['ok']),
      object({ error: { const: 'temporarily_unavailable' } }, ['error']),
    ] },
    AuthLoginResponse: { oneOf: [
      { $ref: '#/components/schemas/SessionLoginUser' },
      object({ require2FA: { const: true }, userId: { type: 'integer' }, message: { type: 'string' } }, ['require2FA', 'userId', 'message']),
      object({ error: { type: 'string' }, type: { type: 'string' }, code: { type: 'string' }, policy: { type: ['object', 'null'], additionalProperties: true } }, ['error']),
    ] },
    OAuthAuthorizeInfo: object({
      client: object({ id: { type: 'string' }, name: { type: 'string' }, type: { type: 'string' }, first_party: { type: 'boolean' }, description: { type: 'string' } }, ['id', 'name', 'type', 'first_party', 'description']),
      scopes: { type: 'array', items: { type: 'string' } }, redirectUri: { type: 'string', format: 'uri' }, state: { type: 'string' },
      apiKeys: { type: 'array', items: object({ id: { type: 'integer' }, name: { type: 'string' } }, ['id', 'name']) }, defaultApiKeyId: { type: ['integer', 'null'] },
    }, ['client', 'scopes', 'redirectUri', 'state', 'apiKeys', 'defaultApiKeyId']),
    OAuthAuthorizationsResponse: object({ ok: { const: true }, authorizations: { type: 'array', items: { $ref: '#/components/schemas/OAuthAuthorization' } } }, ['ok', 'authorizations']),
    OAuthActionResponse: { oneOf: [
      object({ ok: { const: true } }, ['ok']),
      object({ ok: { const: false }, error: { type: 'string' } }, ['ok', 'error']),
    ] },
    AdminUsageExportResponse: object({
      exportedAt: { type: 'string', format: 'date-time' }, days: { type: 'integer' }, groupBy: { type: 'string', enum: ['model_id', 'day'] },
      rows: { type: 'array', items: { type: 'object', properties: {
        group_key: { type: 'string' }, request_count: { type: 'integer' }, tokens_used: { type: 'integer' }, cached_tokens: { type: 'integer' },
        weighted_tokens: { type: 'integer' }, cost: { type: 'number' },
      }, required: ['request_count', 'tokens_used', 'cached_tokens', 'weighted_tokens', 'cost'], additionalProperties: false } },
      summary: { anyOf: [{ type: 'object', properties: { request_count: { type: 'integer' }, tokens_used: { type: 'integer' }, cached_tokens: { type: 'integer' }, weighted_tokens: { type: 'integer' }, cost: { type: 'number' } }, required: ['request_count', 'tokens_used', 'cached_tokens', 'weighted_tokens', 'cost'], additionalProperties: false }, { type: 'null' }] },
      whitelist: object({ aggregate: { type: 'array', items: { type: 'string' } }, group: { type: 'array', items: { type: 'string' } } }, ['aggregate', 'group']),
    }, ['exportedAt', 'days', 'groupBy', 'rows', 'summary', 'whitelist']),
    ThinkingCapability: object({ supportsThinking: { type: 'boolean' }, supportsThinkingBudget: { type: 'boolean' } }, ['supportsThinking', 'supportsThinkingBudget']),
    ThinkingCapabilitiesResponse: { type: 'object', additionalProperties: { $ref: '#/components/schemas/ThinkingCapability' } },
    ProxyUrlImportResponse: object({ success: { const: true }, proxies: { type: 'array', items: { type: 'string', format: 'uri' } }, count: { type: 'integer' } }, ['success', 'proxies', 'count']),
    ProviderImportResponse: { oneOf: [
      object({ success: { const: true }, providerId: { type: 'string' }, updated: { const: true } }, ['success', 'providerId', 'updated']),
      object({ id: { type: 'string' }, imported: object({ created: { type: 'integer' }, updated: { type: 'integer' }, models: { type: 'integer' } }, ['created', 'updated', 'models']) }, ['id', 'imported']),
    ] },
    AdminModelRow: { type: 'object', properties: {
      id: { type: 'string' }, name: { type: 'string' }, provider: { type: 'string' }, provider_name: { type: ['string', 'null'] },
      provider_test_user_agent: { type: 'string' }, test_ok: { type: ['boolean', 'null'] }, test_latency_ms: { type: ['number', 'null'] },
      test_tokens_per_second: { type: ['number', 'null'] }, test_total_tokens: { type: ['integer', 'null'] }, test_error: { type: ['string', 'null'] },
      test_tested_at: { type: ['string', 'null'], format: 'date-time' },
    }, required: ['id', 'name', 'provider', 'provider_test_user_agent'], additionalProperties: true },
    AdminModelsPage: object({
      items: { type: 'array', items: { $ref: '#/components/schemas/AdminModelRow' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' },
      stats: object({ enabledCount: { type: 'integer' }, providerCount: { type: 'integer' }, avgInputPrice: { type: 'number' } }, ['enabledCount', 'providerCount', 'avgInputPrice']),
      providers: { type: 'array', items: object({ id: { type: 'string' }, name: { type: 'string' }, model_count: { type: 'integer' }, enabled_count: { type: 'integer' } }, ['id', 'name', 'model_count', 'enabled_count']) },
      series: { type: 'array', items: { type: 'string' } },
    }, ['items', 'total', 'page', 'limit', 'stats', 'providers', 'series']),
    AdminModelsResponse: { oneOf: [{ type: 'array', items: { $ref: '#/components/schemas/AdminModelRow' } }, { $ref: '#/components/schemas/AdminModelsPage' }] },
    PlaygroundDiagnoseResponse: object({
      columns: { type: 'array', items: { type: 'string' } }, totalRecords: { type: 'integer' },
      recentRecords: { type: 'array', items: object({ id: { type: 'integer' }, user_id: { type: 'integer' }, model_id: { type: 'string' }, tokens_used: { type: 'integer' }, cost: { type: 'number' }, created_at: { type: 'string', format: 'date-time' } }, ['id', 'user_id', 'model_id', 'tokens_used', 'created_at']) },
    }, ['columns', 'totalRecords', 'recentRecords']),
    OpenAIModel: { type: 'object', properties: {
      id: { type: 'string' }, object: { const: 'model' }, created: { type: 'integer' }, owned_by: { type: 'string' }, description: { type: 'string' },
    }, required: ['id', 'object', 'created', 'owned_by'], additionalProperties: true },
    OpenAIModelsResponse: object({ object: { const: 'list' }, data: { type: 'array', items: { $ref: '#/components/schemas/OpenAIModel' } } }, ['object', 'data']),
    PlaygroundChatResponse: { type: 'object', properties: {
      id: { type: 'string' }, object: { type: 'string' }, created: { type: 'integer' }, model: { type: 'string' },
      choices: { type: 'array', items: { type: 'object', properties: {
        index: { type: 'integer' }, message: { type: 'object', properties: { role: { type: 'string' }, content: { type: ['string', 'null'] }, reasoning_content: { type: 'string' } }, required: ['role', 'content'], additionalProperties: true },
        finish_reason: { type: ['string', 'null'] },
      }, required: ['message'], additionalProperties: true } },
      usage: { type: 'object', properties: { prompt_tokens: { type: 'integer' }, completion_tokens: { type: 'integer' }, total_tokens: { type: 'integer' } }, required: ['prompt_tokens', 'completion_tokens', 'total_tokens'], additionalProperties: true },
    }, required: ['choices'], additionalProperties: true },
    GeminiModel: object({
      name: { type: 'string' }, baseModelId: { type: 'string' }, version: { const: '001' }, displayName: { type: 'string' },
      description: { type: 'string' }, inputTokenLimit: { type: 'integer' }, outputTokenLimit: { type: 'integer' },
      supportedGenerationMethods: { type: 'array', items: { type: 'string' } },
    }, ['name', 'baseModelId', 'version', 'displayName', 'description', 'inputTokenLimit', 'outputTokenLimit', 'supportedGenerationMethods']),
    GeminiModelsResponse: object({ models: { type: 'array', items: { $ref: '#/components/schemas/GeminiModel' } } }, ['models']),
    OAuthAccessTokenResponse: object({
      access_token: { type: 'string' }, token_type: { const: 'Bearer' }, expires_in: { type: 'integer' },
      scope: { type: 'string' },
    }, ['access_token', 'token_type', 'expires_in', 'scope']),
    OAuthTokenPairResponse: object({
      access_token: { type: 'string' }, token_type: { const: 'Bearer' }, expires_in: { type: 'integer' },
      refresh_token: { type: 'string' }, scope: { type: 'string' },
    }, ['access_token', 'token_type', 'expires_in', 'refresh_token', 'scope']),
    OAuthTokenErrorResponse: object({ error: { type: 'string' }, error_description: { type: 'string' } }, ['error']),
    UserBalanceGroup: object({
      id: { type: 'integer' }, name: { type: 'string' }, description: nullableString,
      rules: { type: 'array', items: { $ref: '#/components/schemas/TeamQuotaRuleWithUsage' } },
    }, ['id', 'name', 'rules']),
    TeamQuotaRuleWithUsage: object({
      id: { type: 'string' }, rule_type: { type: 'string', enum: ['requests', 'tokens'] },
      rule_value: numberOrString, duration_hours: { type: 'number' }, description: { type: 'string' }, current: { type: 'number' },
    }, ['rule_type', 'current']),
    DailyUsageResponseItem: object({
      date: { type: 'string', format: 'date' }, total_tokens: numberOrString,
      total_cost: numberOrString, total_requests: numberOrString,
    }, ['date', 'total_tokens', 'total_cost', 'total_requests']),
    CcSwitchUsageResponse: object({
      username: { type: 'string' }, balance: { type: 'number' }, total_requests: { type: 'integer' },
      total_tokens: { type: 'integer' }, total_cost: { type: 'number' },
      group: { anyOf: [{ $ref: '#/components/schemas/CcSwitchUsageGroup' }, { type: 'null' }] },
    }, ['username', 'balance', 'total_requests', 'total_tokens', 'total_cost', 'group']),
    CcSwitchUsageGroup: object({
      id: { type: 'integer' }, name: { type: 'string' },
      rules: { type: 'array', items: { $ref: '#/components/schemas/CcSwitchUsageRule' } },
    }, ['id', 'name', 'rules']),
    CcSwitchUsageRule: object({
      type: { type: 'string', enum: ['requests', 'tokens'] }, limit: { type: 'integer' }, used: { type: 'integer' },
      remaining: { type: 'integer' }, window: { type: 'string' },
    }, ['type', 'limit', 'used', 'remaining', 'window']),
    CacheStatusResponse: object({
      success: { type: 'boolean' }, data: { $ref: '#/components/schemas/CacheStatus' },
    }),
    CacheStatus: object({
      isValid: { type: 'boolean' }, remainingTTL: { type: 'number' }, lastFetchTime: nullableString,
      providerCount: { type: 'integer' }, stats: { $ref: '#/components/schemas/CacheStats' },
    }, ['isValid', 'remainingTTL', 'lastFetchTime', 'providerCount', 'stats']),
    CacheStats: object({
      hits: { type: 'integer' }, misses: { type: 'integer' }, hitRate: { type: 'string' },
      totalRequests: { type: 'integer' }, lastHitTime: nullableString, lastMissTime: nullableString,
    }, ['hits', 'misses', 'hitRate', 'totalRequests', 'lastHitTime', 'lastMissTime']),
    ApiKeyEnabledUpdateResponse: object({ success: { const: true }, enabled: { type: 'boolean' } }),
    ApiKeySwallowImagesUpdateResponse: object({ success: { const: true }, swallow_images: { type: 'boolean' } }),
    ApiKeyCommandsUpdateResponse: object({ success: { const: true }, crewrouter_commands: { type: 'boolean' } }),
    ApiKeyClaudeConfig: object({
      env: object({
        ANTHROPIC_BASE_URL: { type: 'string' },
        ANTHROPIC_AUTH_TOKEN: { type: 'string', description: 'Contains the API Key secret. Only the key owner can retrieve this configuration; never log or expose it.' },
        ANTHROPIC_MODEL: { type: 'string' },
        ANTHROPIC_DEFAULT_HAIKU_MODEL: { type: 'string' },
        ANTHROPIC_DEFAULT_SONNET_MODEL: { type: 'string' },
        ANTHROPIC_DEFAULT_OPUS_MODEL: { type: 'string' },
      }),
      model: { type: 'string' }, effortLevel: { type: 'string' },
    }, ['env', 'model', 'effortLevel']),
    ApiKeySchedule: object({
      schedule_enabled: { type: 'boolean' }, schedule_on_time: nullableString,
      schedule_off_time: nullableString, schedule_days: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } },
      schedule_timezone: { type: 'string' },
    }, ['schedule_enabled', 'schedule_on_time', 'schedule_off_time', 'schedule_days', 'schedule_timezone']),
    CurrentModel: object({
      id: { type: 'string' }, name: { type: 'string' }, provider: { type: 'string' },
      series: nullableString, description: nullableString,
    }, ['id', 'name', 'provider']),
    CurrentModelResponse: object({
      currentModel: { anyOf: [{ $ref: '#/components/schemas/CurrentModel' }, { type: 'null' }] },
    }, ['currentModel']),
    CurrentModelUpdateResponse: object({
      success: { const: true },
      model: object({ id: { type: 'string' }, name: { type: 'string' }, provider_enabled: { type: 'boolean' } }, ['id', 'name', 'provider_enabled']),
    }, ['success', 'model']),
    AdminUser: object({
      id: { type: 'integer' }, username: { type: 'string' }, email: nullableString,
      email_verified: { type: 'boolean' }, avatar: nullableString, balance: numberOrString,
      refund_balance: numberOrString, is_admin: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'object', additionalProperties: true } },
      rate_limit_rpm: { type: 'integer' }, rate_limit_tpm: numberOrString,
      created_at: { type: 'string', format: 'date-time' }, team_id: { type: ['integer', 'null'] }, team_name: nullableString,
    }, ['id', 'username', 'email_verified', 'is_admin', 'created_at']),
    AdminUserStats: object({ adminCount: { type: 'integer' }, verifiedCount: { type: 'integer' }, totalBalance: { type: 'number' } }, ['adminCount', 'verifiedCount', 'totalBalance']),
    AdminUsersPage: object({
      items: { type: 'array', items: { $ref: '#/components/schemas/AdminUser' } },
      total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' },
      stats: { $ref: '#/components/schemas/AdminUserStats' },
    }, ['items', 'total', 'page', 'limit', 'stats']),
    AdminUsageLog: object({
      id: { type: 'integer' }, user_id: { type: 'integer' }, model_id: nullableString,
      api_key_id: { type: ['integer', 'null'] }, tokens_used: { type: ['integer', 'string', 'null'] },
      prompt_tokens: { type: ['integer', 'string', 'null'] }, completion_tokens: { type: ['integer', 'string', 'null'] },
      cached_tokens: { type: ['integer', 'string', 'null'] }, provider_id: { type: ['string', 'null'] },
      request_type: nullableString, request_source: { type: 'string' }, user_agent: nullableString,
      latency_ms: { type: ['number', 'string', 'null'] }, ip_address: nullableString,
      custom_instruction_count: { type: 'integer' }, cost: { type: ['number', 'string', 'null'] },
      created_at: { type: 'string', format: 'date-time' }, username: nullableString,
      key_prefix: nullableString, key_name: nullableString, series: nullableString,
      model_name: nullableString, upstream_model_id: nullableString, requested_model: nullableString,
      resolved_model: nullableString, response_model: nullableString, provider_name: nullableString,
    }, ['id', 'user_id', 'request_source', 'custom_instruction_count', 'created_at']),
    AdminUsageLogsResponse: object({
      total: { type: 'integer' }, page: { type: 'integer' },
      logs: { type: 'array', items: { $ref: '#/components/schemas/AdminUsageLog' } },
    }, ['total', 'page', 'logs']),
    AdminUserCodeBalanceItem: object({
      id: { type: 'integer' }, amount: numberOrString, fee_rate: numberOrString,
      code: { type: 'string' }, net_amount: numberOrString,
    }, ['id', 'amount', 'fee_rate', 'code', 'net_amount']),
    AdminStatsFilterOption: object({
      id: { oneOf: [{ type: 'integer' }, { type: 'string' }] }, name: { type: 'string' },
    }, ['id', 'name']),
    AdminStatsFiltersResponse: object({
      users: { type: 'array', items: { $ref: '#/components/schemas/AdminStatsFilterOption' } },
      teams: { type: 'array', items: { $ref: '#/components/schemas/AdminStatsFilterOption' } },
      models: { type: 'array', items: { $ref: '#/components/schemas/AdminStatsFilterOption' } },
      providers: { type: 'array', items: { $ref: '#/components/schemas/AdminStatsFilterOption' } },
      sources: { type: 'array', items: { $ref: '#/components/schemas/AdminStatsFilterOption' } },
      projects: { type: 'array', items: { $ref: '#/components/schemas/AdminStatsFilterOption' } },
    }, ['users', 'teams', 'models', 'providers', 'sources', 'projects']),
    AdminMultiStatsAggregate: object({ id: { type: ['integer', 'string'] }, name: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, ['id', 'name', 'requests', 'tokens', 'cost']),
    AdminMultiStatsCombination: object({ user_id: { type: ['integer', 'null'] }, user_name: { type: 'string' }, team_id: { type: ['integer', 'null'] }, team_name: { type: 'string' }, workspace_path: { type: 'string' }, request_source: { type: 'string' }, model_id: nullableString, model_name: { type: 'string' }, provider_id: nullableString, provider_name: { type: 'string' }, plugin_dim: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: numberOrString, avg_latency: numberOrString, last_activity: { type: 'string', format: 'date-time' }, quota_account_ids: { type: 'array', items: { type: 'string' } } }, ['user_id', 'user_name', 'team_id', 'team_name', 'workspace_path', 'request_source', 'model_id', 'model_name', 'provider_id', 'provider_name', 'plugin_dim', 'requests', 'tokens', 'cost', 'avg_latency', 'last_activity']),
    AdminMultiStatsRelation: object({ left: { type: 'string' }, right: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, ['left', 'right', 'requests', 'tokens', 'cost']),
    AdminMultiStatsSummary: object({ requests: { type: ['integer', 'string'] }, tokens: { type: ['integer', 'string'] }, cost: numberOrString, avg_latency: numberOrString, active_users: { type: ['integer', 'string'] }, active_teams: { type: ['integer', 'string'] }, active_projects: { type: ['integer', 'string'] }, active_models: { type: ['integer', 'string'] }, active_providers: { type: ['integer', 'string'] }, active_sources: { type: ['integer', 'string'] } }),
    AdminMultiStatsResponse: object({ unavailable_dimensions: { type: 'array', items: { type: 'string' } }, provider_quota: { $ref: '#/components/schemas/ProviderQuotaOverviewResponse' }, quota_context: { const: 'independent_provider_accounts_not_additive' }, summary: { $ref: '#/components/schemas/AdminMultiStatsSummary' }, combinations: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsCombination' } }, dimensions: object({ users: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsAggregate' } }, teams: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsAggregate' } }, projects: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsAggregate' } }, models: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsAggregate' } }, providers: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsAggregate' } }, sources: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsAggregate' } }, plugins: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsAggregate' } } }, ['users', 'teams', 'projects', 'models', 'providers', 'sources', 'plugins']), relationships: object({ user_model: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsRelation' } }, team_model: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsRelation' } }, project_source: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsRelation' } }, model_provider: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsRelation' } }, user_project: { type: 'array', items: { $ref: '#/components/schemas/AdminMultiStatsRelation' } } }, ['user_model', 'team_model', 'project_source', 'model_provider', 'user_project']), caveats: { type: 'array', items: { type: 'string' } }, dimensions_list: { type: 'array', items: { type: 'string' } }, metric: { type: 'string' }, data_source: { type: 'string' }, rows: { type: 'array', items: {} }, coverage: { type: 'object', additionalProperties: true } }, ['summary', 'combinations', 'dimensions', 'relationships', 'caveats']),
    PlaygroundHistoryRecord: object({ id: { type: 'integer' }, model: { type: 'string' }, requested_model: nullableString, resolved_model: nullableString, response_model: nullableString, promptTokens: { type: 'integer' }, completionTokens: { type: 'integer' }, totalTokens: { type: 'integer' }, cost: { type: 'number' }, reasoningContent: nullableString, requestParams: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'array', items: {} }, { type: 'null' }] }, finishReason: nullableString, response: nullableString, messages: { anyOf: [{ type: 'array', items: {} }, { type: 'object', additionalProperties: true }, { type: 'null' }] }, createdAt: { type: 'string', format: 'date-time' } }, ['id', 'model', 'requested_model', 'resolved_model', 'response_model', 'promptTokens', 'completionTokens', 'totalTokens', 'cost', 'reasoningContent', 'requestParams', 'finishReason', 'response', 'messages', 'createdAt']),
    PlaygroundHistoryResponse: object({ total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' }, records: { type: 'array', items: { $ref: '#/components/schemas/PlaygroundHistoryRecord' } } }, ['total', 'limit', 'offset', 'records']),
    UserPolicyRoleResponse: object({
      canManagePolicies: { type: 'boolean' }, readOnly: { type: 'boolean' }, all: { type: 'boolean' },
      teamIds: { type: 'array', items: { type: 'integer' } },
      roles: { type: 'array', items: { type: 'object', properties: { team_id: { type: 'integer' }, role: { type: 'string', enum: ['owner', 'admin', 'viewer'] } }, required: ['team_id', 'role'], additionalProperties: false } },
    }, ['canManagePolicies', 'all', 'teamIds']),
    UserPolicyBlock: object({ id: { type: 'integer' }, policy_id: { type: ['integer', 'null'] }, policy_name: nullableString, action: { type: 'string' }, decision: { type: 'string' }, request_source: nullableString, requested_model: nullableString, status_code: { type: ['integer', 'null'] }, reason: nullableString, created_at: { type: 'string', format: 'date-time' } }, ['id', 'policy_id', 'policy_name', 'action', 'decision', 'request_source', 'requested_model', 'status_code', 'reason', 'created_at']),
    UserPolicyAppeal: object({ id: { type: 'integer' }, policy_id: { type: ['integer', 'null'] }, hit_id: { type: ['integer', 'null'] }, user_id: { type: 'integer' }, status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'expired'] }, reason: { type: 'string' }, resolution: { type: 'string' }, assigned_to: { type: ['integer', 'null'] }, exemption_id: { type: ['integer', 'null'] }, sla_due_at: { type: ['string', 'null'], format: 'date-time' }, created_at: { type: 'string', format: 'date-time' }, resolved_at: { type: ['string', 'null'], format: 'date-time' }, policy_name: nullableString }, ['id', 'policy_id', 'hit_id', 'user_id', 'status', 'reason', 'resolution', 'assigned_to', 'exemption_id', 'sla_due_at', 'created_at', 'resolved_at']),
    UserPolicyApproval: object({ id: { type: 'integer' }, kind: { type: 'string', enum: ['change', 'request'] }, policy_id: { type: ['integer', 'null'] }, requested_by: { type: ['integer', 'null'] }, approver_id: { type: ['integer', 'null'] }, status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'expired'] }, payload: { type: 'object', additionalProperties: true }, preview: { type: 'object', additionalProperties: true }, expires_at: { type: ['string', 'null'], format: 'date-time' }, resolved_at: { type: ['string', 'null'], format: 'date-time' }, note: { type: 'string' }, created_at: { type: 'string', format: 'date-time' } }, ['id', 'kind', 'policy_id', 'requested_by', 'approver_id', 'status', 'payload', 'preview', 'expires_at', 'resolved_at', 'note', 'created_at']),
    UserPolicyMineResponse: object({ suspension: { $ref: '#/components/schemas/PolicySuspensionState' }, bypass: { type: 'boolean' }, bypass_until: { type: ['string', 'null'], format: 'date-time' }, settings: object({ enforcement_mode: { type: 'string' }, allowlist_dimensions: { type: 'array', items: { type: 'string' } } }, ['enforcement_mode', 'allowlist_dimensions']), policies: { type: 'array', items: { $ref: '#/components/schemas/PolicyRecord' } }, exemptions: { type: 'array', items: { $ref: '#/components/schemas/PolicyExemption' } } }, ['suspension', 'bypass', 'bypass_until', 'settings', 'policies', 'exemptions']),
    UserContextPressureResponse: object({ pressureLevel: { type: 'string', enum: ['ok', 'warning', 'critical'] }, estimatedWindowPct: { type: 'number' }, suggestion: { type: 'string' }, requests: { type: 'integer' } }, ['pressureLevel', 'estimatedWindowPct', 'suggestion']),
    UserLeaderboardItem: object({ userId: { type: 'integer' }, username: { type: 'string' }, avatar: nullableString, totalRequests: { type: 'integer' }, totalTokens: { type: 'integer' }, totalPoints: { type: 'number' }, totalPrompt: { type: 'integer' }, totalCached: { type: 'integer' }, cacheHitRate: { type: 'number' }, balance: { type: 'number' }, rank: { type: 'integer' }, isCurrentUser: { type: 'boolean' } }, ['userId', 'username', 'avatar', 'totalRequests', 'totalTokens', 'totalPoints', 'totalPrompt', 'totalCached', 'cacheHitRate', 'balance', 'rank', 'isCurrentUser']),
    UserLeaderboardResponse: object({ leaderboard: { type: 'array', items: { $ref: '#/components/schemas/UserLeaderboardItem' } }, totalUsers: { type: 'integer' }, currentUserRank: { type: 'integer' } }, ['leaderboard', 'totalUsers', 'currentUserRank']),
    UserProjectStatsSummary: object({ requests: { type: 'integer' }, tokens: { type: ['integer', 'string'] }, cost: numberOrString, projects: { type: 'integer' }, active_days: { type: 'integer' }, first_activity: nullableString, last_activity: nullableString, analysis_status: { type: 'object', additionalProperties: true } }),
    UserProjectStatsItem: object({ workspace_path: { type: 'string' }, requests: { type: 'integer' }, tokens: { type: ['integer', 'string'] }, cost: numberOrString, active_days: { type: 'integer' }, first_activity: nullableString, last_activity: nullableString, avg_characters: { type: ['integer', 'null'] }, sources: { type: 'object', additionalProperties: { type: 'integer' } } }),
    UserProjectStatsDailyItem: object({ date: { type: 'string', format: 'date' }, requests: { type: 'integer' }, tokens: { type: ['integer', 'string'] }, cost: numberOrString, projects: { type: 'integer' } }, ['date', 'requests', 'tokens', 'cost', 'projects']),
    UserProjectStatsResponse: object({ summary: { $ref: '#/components/schemas/UserProjectStatsSummary' }, projects: { type: 'array', items: { $ref: '#/components/schemas/UserProjectStatsItem' } }, daily: { type: 'array', items: { $ref: '#/components/schemas/UserProjectStatsDailyItem' } } }, ['summary', 'projects', 'daily']),
    AdminCustomInstructionItem: object({ fingerprint: { type: 'string' }, file: { type: 'string' }, source: { type: 'string' }, chars: { type: 'integer' }, occurrence_count: { type: 'integer' }, user_count: { type: 'integer' }, first_seen: { type: 'string', format: 'date-time' }, last_seen: { type: 'string', format: 'date-time' }, truncated: { type: 'boolean' }, positions: { type: 'array', items: { type: 'string' } }, sample_record_id: { type: ['integer', 'string', 'null'] }, preview: { type: 'string' } }, ['fingerprint', 'file', 'source', 'chars', 'occurrence_count', 'user_count', 'first_seen', 'last_seen', 'truncated', 'positions', 'sample_record_id', 'preview']),
    AdminCustomInstructionsResponse: object({ total: { type: 'integer' }, page: { type: 'integer' }, pageSize: { type: 'integer' }, scan_window_days: { type: 'integer' }, scan_max_records: { type: 'integer' }, items: { type: 'array', items: { $ref: '#/components/schemas/AdminCustomInstructionItem' } } }, ['total', 'page', 'pageSize', 'scan_window_days', 'scan_max_records', 'items']),
    AdminCustomInstructionDetail: object({ fingerprint: { type: 'string' }, file: { type: 'string' }, source: { type: 'string' }, content: { type: 'string' }, chars: { type: 'integer' }, truncated: { type: 'boolean' }, positions: { type: 'array', items: { type: 'string' } }, occurrence_count: { type: 'integer' }, user_count: { type: 'integer' }, first_seen: { type: 'string', format: 'date-time' }, last_seen: { type: 'string', format: 'date-time' }, sample_record_id: { type: ['integer', 'string', 'null'] }, recent_refs: { type: 'array', items: { type: 'object', properties: { record_id: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' }, user_id: { type: 'integer' }, username: nullableString, model_id: nullableString, request_source: { type: 'string' } }, required: ['record_id', 'created_at', 'user_id', 'request_source'], additionalProperties: false } }, additionalProperties: false }, ['fingerprint', 'file', 'source', 'content', 'chars', 'truncated', 'positions', 'occurrence_count', 'user_count', 'first_seen', 'last_seen', 'sample_record_id', 'recent_refs']),
    UserAuditLogItem: object({ id: { type: 'integer' }, action: { type: 'string' }, resource_type: nullableString, resource_id: nullableString, description: { type: 'string' }, details: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'array', items: {} }, { type: 'string' }, { type: 'null' }] }, ip_address: nullableString, status: { type: 'string' }, duration_ms: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' } }, ['id', 'action', 'resource_type', 'resource_id', 'description', 'details', 'ip_address', 'status', 'duration_ms', 'created_at']),
    UserAuditLogsResponse: object({ items: { type: 'array', items: { $ref: '#/components/schemas/UserAuditLogItem' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, ['items', 'total', 'page', 'limit']),
    UserAvatarUploadResponse: object({ success: { const: true }, url: { type: 'string', format: 'uri' } }, ['success', 'url']),
    UserProviderEndpoint: object({ url: { type: 'string', format: 'uri' }, format: nullableString, enabled: { type: 'boolean' }, label: nullableString }, ['url', 'enabled']),
    UserOwnedProvider: object({ id: { type: 'string' }, name: { type: 'string' }, base_url: { type: 'string', format: 'uri' }, format: nullableString, endpoints: { type: 'array', items: { $ref: '#/components/schemas/UserProviderEndpoint' } }, enabled: { type: 'boolean' }, notes: nullableString, models_url: nullableString, test_user_agent: nullableString, forward_headers: { anyOf: [{ type: 'object', additionalProperties: { type: 'string' } }, { type: 'array', items: {} }, { type: 'null' }] }, created_at: { type: 'string', format: 'date-time' }, model_count: { type: 'integer' } }, ['id', 'name', 'base_url', 'format', 'endpoints', 'enabled', 'created_at', 'model_count']),
    InstanceCapabilities: object({ ai: { type: 'boolean' }, modelLibrary: { type: 'boolean' }, models: { type: 'boolean' }, providers: { type: 'boolean' }, personalProviders: { type: 'boolean' }, playground: { type: 'boolean' }, apiKeys: { type: 'boolean' }, usage: { type: 'boolean' }, adminStats: { type: 'boolean' }, multiUser: { type: 'boolean' }, teamMembers: { type: 'boolean' }, teamAdmin: { type: 'boolean' }, sharedApiKeys: { type: 'boolean' }, projects: { type: 'boolean' }, auditLogs: { type: 'boolean' }, teamProjects: { type: 'boolean' }, teamAuditLogs: { type: 'boolean' }, teamPolicies: { type: 'boolean' } }, ['ai', 'modelLibrary', 'models', 'providers', 'personalProviders', 'playground', 'apiKeys', 'usage', 'adminStats', 'multiUser', 'teamMembers', 'teamAdmin', 'sharedApiKeys', 'projects', 'auditLogs', 'teamProjects', 'teamAuditLogs', 'teamPolicies']),
    InstanceEditionMetadata: object({ runtime: { type: 'string', enum: ['server', 'desktop-local'] }, edition: { type: 'string', enum: ['personal', 'team'] }, auth: object({ required: { type: 'boolean' }, methods: { type: 'array', items: { type: 'string', enum: ['password', 'feishu', 'passport'] } } }, ['required', 'methods']), capabilities: { $ref: '#/components/schemas/InstanceCapabilities' } }, ['runtime', 'edition', 'auth', 'capabilities']),
    SetupStatusResponse: object({ needsSetup: { type: 'boolean' }, needsEdition: { type: 'boolean' }, dbReady: { type: 'boolean' }, authMode: { type: ['string', 'null'], enum: ['feishu', 'passport', null] }, edition: { type: ['string', 'null'], enum: ['personal', 'team', null] }, runtime: { type: 'string', enum: ['server', 'desktop-local'] }, auth: object({ required: { type: 'boolean' }, methods: { type: 'array', items: { type: 'string' } } }, ['required', 'methods']), capabilities: { anyOf: [{ $ref: '#/components/schemas/InstanceCapabilities' }, { type: 'null' }] }, error: { type: 'string' } }, ['needsSetup', 'dbReady']),
    SetupEditionResponse: object({ success: { const: true }, existingInstallation: { type: 'boolean' }, setupComplete: { type: 'boolean' }, runtime: { type: 'string', enum: ['server', 'desktop-local'] }, edition: { type: 'string', enum: ['personal', 'team'] }, auth: { $ref: '#/components/schemas/InstanceEditionMetadata/properties/auth' }, capabilities: { $ref: '#/components/schemas/InstanceCapabilities' } }, ['success', 'existingInstallation', 'setupComplete', 'runtime', 'edition', 'auth', 'capabilities']),
    SetupAdminResponse: object({ success: { const: true }, user: object({ id: { type: 'integer' }, username: { type: 'string' }, email: { type: 'string' }, is_admin: { type: 'boolean' } }, ['id', 'username', 'email', 'is_admin']), runtime: { type: 'string' }, edition: { type: 'string', enum: ['personal', 'team'] }, auth: { $ref: '#/components/schemas/InstanceEditionMetadata/properties/auth' }, capabilities: { $ref: '#/components/schemas/InstanceCapabilities' } }, ['success', 'user']),
    AdminRetentionConfig: object({
      provider_quota_days: { type: 'integer' }, compress_days: { type: 'integer' },
      purge_days: { type: 'integer' }, compress_size_gb: { type: 'integer' },
      purge_size_gb: { type: 'integer' }, agg_enabled: { type: 'boolean' },
    }, ['provider_quota_days', 'compress_days', 'purge_days', 'compress_size_gb', 'purge_size_gb', 'agg_enabled']),
    AdminRetentionConfigUpdate: object({
      provider_quota_days: { type: 'integer' }, compress_days: { type: 'integer' },
      purge_days: { type: 'integer' }, compress_size_gb: { type: 'integer' },
      purge_size_gb: { type: 'integer' }, agg_enabled: { type: 'boolean' },
    }, ['compress_days', 'purge_days', 'compress_size_gb', 'purge_size_gb', 'agg_enabled']),
    AdminRetentionConfigUpdateResponse: object({
      success: { const: true }, provider_quota_days: { type: 'integer' }, compress_days: { type: 'integer' },
      purge_days: { type: 'integer' }, compress_size_gb: { type: 'integer' },
      purge_size_gb: { type: 'integer' }, agg_enabled: { type: 'boolean' },
    }, ['success']),
    AdminSeriesIcon: object({
      name: { type: 'string' }, icon_url: { type: 'string' }, created_at: { type: 'string', format: 'date-time' },
    }, ['name', 'icon_url', 'created_at']),
    AdminProduct: object({
      id: { type: 'integer' }, name: { type: 'string' }, description: nullableString,
      price: numberOrString, image_url: nullableString, link: nullableString,
      is_active: { type: 'boolean' }, sort_order: { type: 'integer' },
      created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' },
    }, ['id', 'name', 'is_active', 'sort_order', 'created_at', 'updated_at']),
    AdminProductCreateRequest: object({
      name: { type: 'string' }, description: { type: 'string' }, price: numberOrString,
      image_url: { type: 'string' }, link: { type: 'string' }, is_active: { type: 'boolean' }, sort_order: { type: 'integer' },
    }, ['name']),
    AdminProductUpdateRequest: object({
      name: { type: 'string' }, description: { type: 'string' }, price: numberOrString,
      image_url: { type: 'string' }, link: { type: 'string' }, is_active: { type: 'boolean' }, sort_order: { type: 'integer' },
    }, ['name', 'description', 'price', 'image_url', 'link', 'is_active', 'sort_order']),
    TeamMember: object({
      id: { type: 'integer' }, username: { type: 'string' }, email: nullableString,
      avatar: nullableString, created_at: { type: 'string', format: 'date-time' },
    }, ['id', 'username', 'created_at']),
    AdminTeam: object({
      id: { type: 'integer' }, name: { type: 'string' }, description: nullableString,
      created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' },
      is_default: { type: 'boolean' }, is_frontier: { type: 'boolean' }, hide_provider_quota: { type: 'boolean' },
      is_personal: { type: 'boolean' }, member_count: { type: 'integer' }, rule_count: { type: 'integer' },
    }, ['id', 'name']),
    TeamModelListItem: object({
      mapping_id: { type: ['integer', 'null'] }, enabled: { type: 'boolean' },
      model_id: { type: 'string' }, name: { type: 'string' }, provider: nullableString,
      series: nullableString, description: nullableString,
      input_price_per_1k_tokens: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      output_price_per_1k_tokens: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      icon_url: nullableString, upstream_model_id: nullableString, alias: nullableString,
      model_multiplier: numberOrString, test_ok: { type: ['boolean', 'null'] },
      test_latency_ms: { type: ['number', 'string', 'null'] }, test_tokens_per_second: { type: ['number', 'string', 'null'] },
      test_error: nullableString, test_tested_at: nullableString,
      provider_id: nullableString, provider_name: nullableString, provider_enabled: { type: ['boolean', 'null'] },
    }, ['enabled', 'model_id', 'name']),
    UserUsageLog: object({
      id: { type: 'integer' }, user_id: { type: 'integer' }, model_id: nullableString,
      api_key_id: { type: ['integer', 'null'] }, tokens_used: { type: ['integer', 'string', 'null'] },
      prompt_tokens: { type: ['integer', 'string', 'null'] }, completion_tokens: { type: ['integer', 'string', 'null'] },
      cached_tokens: { type: ['integer', 'string', 'null'] }, provider_id: { type: ['string', 'null'] },
      request_type: nullableString, request_source: { type: 'string' }, user_agent: nullableString,
      latency_ms: { type: ['number', 'string', 'null'] }, ip_address: nullableString,
      cost: { type: ['number', 'string', 'null'] }, created_at: { type: 'string', format: 'date-time' },
      key_prefix: nullableString, key_name: nullableString, series: nullableString,
      model_name: nullableString, upstream_model_id: nullableString, requested_model: nullableString,
      resolved_model: nullableString, response_model: nullableString, provider_name: nullableString,
    }, ['id', 'user_id', 'request_source', 'created_at']),
    UserUsageLogsResponse: object({
      total: { type: 'integer' }, page: { type: 'integer' },
      logs: { type: 'array', items: { $ref: '#/components/schemas/UserUsageLog' } },
    }, ['total', 'page', 'logs']),
    UserUsageLogDetail: {
      allOf: [
        { $ref: '#/components/schemas/UserUsageLog' },
        object({
          is_stream: { type: ['boolean', 'null'] }, ttft_ms: numberOrString,
          upstream_first_byte_ms: numberOrString, generation_ms: numberOrString, tpot_ms: numberOrString,
          output_tps: numberOrString, e2e_ms: numberOrString, upstream_processing_ms: numberOrString,
          service_tier: nullableString, rate_limit: {}, messages: {}, response: {},
        }),
      ],
      description: 'Detailed user-owned usage record. messages and response are opaque upstream JSON and may contain sensitive/high-volume data.',
    },
    UserUsageLogDetailResponse: object({
      log: { $ref: '#/components/schemas/UserUsageLogDetail' },
    }, ['log']),
    AdminUsageLog: {
      allOf: [
        { $ref: '#/components/schemas/UserUsageLog' },
        object({ username: nullableString, custom_instruction_count: { type: 'integer' } }, ['custom_instruction_count']),
      ],
      description: 'Administrator-visible usage record. Restricted to authenticated administrators.',
    },
    AdminUsageLogsResponse: object({
      total: { type: 'integer' }, page: { type: 'integer' },
      logs: { type: 'array', items: { $ref: '#/components/schemas/AdminUsageLog' } },
    }, ['total', 'page', 'logs']),
    StatsFilterOption: object({ id: { type: 'string' }, name: { type: 'string' } }, ['id', 'name']),
    StatsFilterTeam: object({ id: { type: 'integer' }, name: { type: 'string' } }, ['id', 'name']),
    UserStatsFiltersResponse: object({
      sources: { type: 'array', items: { $ref: '#/components/schemas/StatsFilterOption' } },
      models: { type: 'array', items: { $ref: '#/components/schemas/StatsFilterOption' } },
      providers: { type: 'array', items: { $ref: '#/components/schemas/StatsFilterOption' } },
      teams: { type: 'array', items: { $ref: '#/components/schemas/StatsFilterTeam' } },
    }, ['sources', 'models', 'providers', 'teams']),
    ProviderQuotaSummary: {
      type: 'object',
      properties: {
        id: { type: 'string' }, name: { type: 'string' }, quota: {}, keys: { type: 'array', items: {} },
        aggregated: {}, cached: { type: 'boolean' }, checked_at: nullableString, last_attempt_at: nullableString,
        last_valid_at: nullableString, status: { type: 'string' }, coverage: {}, stale: { type: 'boolean' },
        error: { type: 'string' }, history: {},
      },
      required: ['id', 'name', 'quota', 'keys', 'aggregated', 'cached', 'checked_at', 'last_attempt_at', 'last_valid_at', 'status', 'coverage', 'stale'],
      additionalProperties: true,
      description: 'Outer status fields are stable. Quota, key and coverage payloads are provider-specific and intentionally opaque.',
    },
    UserProviderQuotaResponse: object({
      providers: { type: 'array', items: { $ref: '#/components/schemas/ProviderQuotaSummary' } },
    }, ['providers']),
    ApiKeyQueueItem: object({
      model_id: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' },
      provider: nullableString, series: nullableString, icon_url: nullableString, sort_order: { type: 'integer' },
    }, ['model_id', 'id', 'name', 'sort_order']),
    ApiKeyAvailableModel: object({
      id: { type: 'string' }, name: { type: 'string' }, provider: { type: 'string' },
      series: nullableString, description: nullableString, enabled: { type: 'boolean' }, icon_url: nullableString,
      input_price_per_1k_tokens: numberOrString, output_price_per_1k_tokens: numberOrString,
      assigned: { type: 'boolean' }, sort_order: { type: ['integer', 'null'] },
    }, ['id', 'name', 'provider', 'enabled', 'assigned']),
    ApiKeyModelsResponse: object({
      models: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyAvailableModel' } },
      queue: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyQueueItem' } },
    }, ['models', 'queue']),
    ApiKeyModelsUpdateResponse: object({
      success: { const: true }, modelIds: { type: 'array', items: { type: 'string' } },
      current_model_id: nullableString,
    }, ['success', 'modelIds', 'current_model_id']),
    ApiKeyTagsResponse: object({ tags: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyTag' } } }, ['tags']),
    UserModelListItem: object({
      id: { type: 'string' }, upstream_model_id: { type: 'string' }, name: { type: 'string' },
      alias: nullableString, provider: { type: 'string' }, provider_name: { type: 'string' },
      input_price_per_1k_tokens: numberOrString, output_price_per_1k_tokens: numberOrString,
      output_kind: { type: 'string', enum: ['chat', 'image'] },
    }, ['id', 'upstream_model_id', 'name', 'provider', 'provider_name', 'output_kind']),
    UserModelInfo: object({
      model_id: { type: 'string' }, name: { type: 'string' }, alias: nullableString,
      series: nullableString, description: nullableString,
      input_price_per_1k_tokens: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      output_price_per_1k_tokens: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      cached_output_price_per_1k_tokens: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      reference_input_price_per_1k_tokens: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      reference_output_price_per_1k_tokens: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      rate_limit_rpm: { type: ['integer', 'null'] }, rate_limit_tpm: { anyOf: [{ type: 'integer' }, { type: 'string' }, { type: 'null' }] },
      icon_url: nullableString, series_icon_url: nullableString, created_by: { type: ['integer', 'null'] },
      enabled: { type: 'boolean' }, billing_mode: nullableString,
      model_multiplier: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      completion_multiplier: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      thinking_model_id: nullableString, non_thinking_model_id: nullableString,
      upstream_model_id: { type: 'string' }, provider_id: { type: 'string' }, provider_name: { type: 'string' },
      test_ok: { type: ['boolean', 'null'] }, test_latency_ms: { type: ['number', 'string', 'null'] },
      test_tokens_per_second: { type: ['number', 'string', 'null'] }, test_total_tokens: numberOrString,
      test_error: nullableString, test_tested_at: nullableString,
    }, ['model_id', 'name', 'enabled', 'upstream_model_id', 'provider_id', 'provider_name']),
    UserOwnedModelListItem: object({
      id: { type: 'string' }, name: { type: 'string' }, alias: nullableString, provider: { type: 'string' },
      series: nullableString, description: nullableString, enabled: { type: 'boolean' },
      input_price_per_1k_tokens: numberOrString, output_price_per_1k_tokens: numberOrString,
      cached_output_price_per_1k_tokens: numberOrString, reference_input_price_per_1k_tokens: numberOrString,
      reference_output_price_per_1k_tokens: numberOrString, rate_limit_rpm: { type: ['integer', 'null'] },
      rate_limit_tpm: { type: ['integer', 'string', 'null'] }, icon_url: nullableString,
      created_by: { type: ['integer', 'null'] }, billing_mode: { type: 'string' },
      model_multiplier: numberOrString, completion_multiplier: numberOrString,
      upstream_model_id: { type: 'string' }, thinking_model_id: nullableString,
      non_thinking_model_id: nullableString, provider_name: { type: 'string' }, display_upstream_id: { type: 'string' },
    }, ['id', 'name', 'provider', 'enabled', 'upstream_model_id', 'provider_name', 'display_upstream_id']),
    UserModelCreated: object({ success: { const: true }, model_id: { type: 'string' } }, ['success', 'model_id']),
    UserModelMutationResult: object({ success: { const: true } }, ['success']),
    UserModelBatchDeleteResult: object({ success: { const: true }, deleted: { type: 'integer' } }, ['success', 'deleted']),
    UserModelBatchUpdateResult: object({ success: { const: true }, updated: { type: 'integer' } }, ['success', 'updated']),
    ApiKeyMemberCreated: object({ id: { type: 'integer' }, username: { type: 'string' }, email: nullableString, created_at: { type: 'string', format: 'date-time' } }, ['id', 'username', 'created_at']),
    ApiKeyCreated: object({
      id: { type: 'integer' }, name: { type: 'string' }, key_prefix: { type: 'string' },
      key_value: { type: 'string', description: 'API Key secret. Returned only once at creation; store securely.' },
      key: { type: 'string', description: 'API Key secret. Returned only once at creation; store securely.' },
      custom_model_name: { type: 'string' }, created_at: { type: 'string', format: 'date-time' },
      expires_at: { type: ['string', 'null'], format: 'date-time' }, permissions: { type: 'array', items: { type: 'string' } }, key_group: { type: 'string' },
    }, ['id', 'name', 'key_prefix', 'key_value', 'key', 'custom_model_name', 'created_at', 'permissions', 'key_group']),
    ApiKeyMemberLeft: object({ success: { const: true }, api_key_id: { type: 'integer' } }, ['success', 'api_key_id']),
    AdminOAuthClient: object({
      client_id: { type: 'string' }, name: { type: 'string' }, type: { type: 'string', enum: ['public', 'confidential'] },
      first_party: { type: 'boolean' }, enabled: { type: 'boolean' }, scopes: { type: 'array', items: { type: 'string' } },
      redirect_uris: { type: 'array', items: { type: 'string', format: 'uri-reference' } }, allow_loopback_any_path: { type: 'boolean' },
      description: { type: 'string' }, source: { type: 'string' }, editable: { type: 'boolean' }, builtin: { type: 'boolean' },
      has_secret: { type: 'boolean' }, secret_hint: nullableString,
      created_at: nullableString, updated_at: nullableString,
    }, ['client_id', 'name', 'type', 'first_party', 'enabled', 'scopes', 'redirect_uris', 'allow_loopback_any_path', 'description', 'source', 'editable', 'builtin', 'has_secret', 'secret_hint', 'created_at', 'updated_at']),
    AdminOAuthClientListResponse: object({
      success: { const: true }, clients: { type: 'array', items: { $ref: '#/components/schemas/AdminOAuthClient' } },
      scopes: { type: 'array', items: { type: 'object', properties: { scope: { type: 'string' }, description: { type: 'string' } }, required: ['scope', 'description'] } },
    }, ['success', 'clients', 'scopes']),
    AdminOAuthClientCreateResponse: object({
      success: { const: true }, client: { $ref: '#/components/schemas/AdminOAuthClient' },
      client_secret: { type: 'string', description: 'Returned only once for confidential clients.' }, warning: { type: 'string' },
    }, ['success', 'client']),
    AdminOAuthClientUpdateResponse: object({
      success: { const: true }, client: { $ref: '#/components/schemas/AdminOAuthClient' }, revokedTokens: { type: 'integer' },
      client_secret: { type: 'string', description: 'Returned only when rotating a confidential client secret.' }, warning: { type: 'string' },
    }, ['success', 'client', 'revokedTokens']),
    AdminOAuthClientRotateResponse: object({
      success: { const: true }, client: { $ref: '#/components/schemas/AdminOAuthClient' }, client_secret: { type: 'string' },
      revokedTokens: { type: 'integer' }, warning: { type: 'string' },
    }, ['success', 'client', 'client_secret', 'revokedTokens', 'warning']),
    AdminOAuthClientDeleteResponse: object({ success: { const: true }, revokedTokens: { type: 'integer' } }, ['success', 'revokedTokens']),
    ModelLibraryHiddenResult: object({
      success: { const: true }, scope: { type: 'string', enum: ['team', 'provider', 'model'] },
      teamId: { type: ['integer', 'null'] }, providerId: nullableString, modelId: nullableString, hidden: { type: 'boolean' },
    }, ['success', 'scope', 'teamId', 'providerId', 'modelId', 'hidden']),
    ModelLibraryStarResult: object({
      success: { const: true }, teamId: { type: 'integer' }, providerId: { type: 'string' },
      modelId: { type: 'string' }, starred: { type: 'boolean' },
    }, ['success', 'teamId', 'providerId', 'modelId', 'starred']),
    ModelLibraryOrderByTestResult: object({
      success: { const: true }, sort: { type: 'string' }, teams: { type: 'integer' }, providers: { type: 'integer' }, models: { type: 'integer' },
    }, ['success', 'sort', 'teams', 'providers', 'models']),
    RetentionTaskQueued: object({ taskId: { type: 'string' }, status: { const: 'queued' } }, ['taskId', 'status']),
    RetentionTaskStatus: object({
      taskId: { type: 'string' }, kind: { type: 'string', enum: ['compress', 'purge'] },
      status: { type: 'string', enum: ['queued', 'running', 'completed', 'failed'] },
      startedAt: { type: ['string', 'null'], format: 'date-time' }, finishedAt: { type: ['string', 'null'], format: 'date-time' },
      result: {}, error: { type: ['string', 'null'] },
    }, ['taskId', 'kind', 'status']),
    RetentionConfigResponse: object({
      provider_quota_days: { type: 'integer' }, compress_days: { type: 'integer' }, purge_days: { type: 'integer' },
      compress_size_gb: { type: 'integer' }, purge_size_gb: { type: 'integer' }, agg_enabled: { type: 'boolean' },
    }, ['provider_quota_days', 'compress_days', 'purge_days', 'compress_size_gb', 'purge_size_gb', 'agg_enabled']),
    RequestQuotaConfig: object({
      enabled: { type: 'boolean' }, mode: { type: 'string', enum: ['async', 'strict'] },
      reconciliation_seconds: { type: 'integer', minimum: 0, maximum: 86400 }, max_tries: { type: 'integer', minimum: 1, maximum: 20 },
      worker_interval_ms: { type: 'integer', minimum: 500, maximum: 60000 }, batch_size: { type: 'integer', minimum: 1, maximum: 100 },
      lease_seconds: { type: 'integer', minimum: 30, maximum: 3600 },
    }, ['enabled', 'mode', 'reconciliation_seconds', 'max_tries', 'worker_interval_ms', 'batch_size', 'lease_seconds']),
    RequestQuotaConfigResponse: object({ success: { const: true }, config: { $ref: '#/components/schemas/RequestQuotaConfig' } }, ['success', 'config']),
    AgentWebConfigResponse: object({
      search: object({
        enabled: { type: 'boolean' }, provider: { type: 'string', enum: ['tavily', 'brave', 'serper'] },
        apiKey: { type: 'string', description: 'Masked: non-empty is represented as [configured]; secret value is never returned.' },
        hasApiKey: { type: 'boolean' }, maxResults: { type: 'integer', minimum: 1, maximum: 8 }, timeoutMs: { type: 'integer', minimum: 1000, maximum: 15000 },
      }, ['enabled', 'provider', 'apiKey', 'hasApiKey', 'maxResults', 'timeoutMs']),
      fetch: object({ enabled: { type: 'boolean' }, maxBytes: { type: 'integer' }, timeoutMs: { type: 'integer' } }, ['enabled', 'maxBytes', 'timeoutMs']),
    }, ['search', 'fetch']),
    AgentManageThread: object({
      id: { type: 'integer' }, title: { type: 'string' }, model_id: { type: 'string' },
      created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' },
    }, ['id', 'title', 'model_id', 'created_at', 'updated_at']),
    AgentManageMessage: object({
      role: { type: 'string' }, content: { type: 'string' }, tool_calls: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
      tool_call_id: { type: ['string', 'null'] }, tool_name: { type: ['string', 'null'] },
      attachments: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
    }, ['role', 'content', 'tool_calls', 'tool_call_id', 'tool_name', 'attachments']),
    AgentManageApproval: object({
      id: { type: 'integer' }, tool_call_id: { type: 'string' }, tool_name: { type: 'string' },
      arguments: { type: 'object', additionalProperties: true }, status: { type: 'string' },
      preview: { type: ['object', 'null'], additionalProperties: true },
    }, ['id', 'tool_call_id', 'tool_name', 'arguments', 'status', 'preview']),
    AgentManageThreadDetail: object({
      id: { type: 'integer' }, title: { type: 'string' }, model_id: { type: 'string' },
      created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' },
      messages: { type: 'array', items: { $ref: '#/components/schemas/AgentManageMessage' } },
      approval: { anyOf: [{ $ref: '#/components/schemas/AgentManageApproval' }, { type: 'null' }] },
      attachments: { type: 'array', items: { type: 'object', additionalProperties: true } },
    }, ['id', 'title', 'model_id', 'created_at', 'updated_at', 'messages', 'approval', 'attachments']),
    ClientEventSource: object({
      harness: { type: 'string' }, active_sessions: { type: 'integer' }, tool_calls: { type: 'integer' },
      failure_count: { type: 'integer' }, total_events: { type: 'integer' }, last_event_at: { type: ['string', 'null'], format: 'date-time' },
      avg_latency_ms: { type: 'number' }, suspected_offline: { type: 'boolean' },
    }, ['harness', 'active_sessions', 'tool_calls', 'failure_count', 'total_events', 'last_event_at', 'avg_latency_ms', 'suspected_offline']),
    ClientEventMachine: object({
      id: { type: 'string' }, name: { type: 'string' }, harness: { type: 'string' }, last_event_at: { type: 'string', format: 'date-time' },
      last_session: { type: ['string', 'null'] }, failure_count: { type: 'integer' }, latency_ms: { type: 'number' }, suspected_offline: { type: 'boolean' },
    }, ['id', 'name', 'harness', 'last_event_at', 'last_session', 'failure_count', 'latency_ms', 'suspected_offline']),
    ClientEventSession: object({
      harness: { type: 'string' }, session_id: { type: ['string', 'null'] }, logical_session_id: { type: ['string', 'null'] },
      cwd: { type: ['string', 'null'] }, tool_name: { type: ['string', 'null'] }, ts: { type: 'string', format: 'date-time' },
      machine_id: { type: ['string', 'null'] }, machine_name: { type: ['string', 'null'] },
    }, ['harness', 'session_id', 'logical_session_id', 'cwd', 'tool_name', 'ts', 'machine_id', 'machine_name']),
    ClientEventLiveResponse: object({
      window: { type: 'integer' }, sources: { type: 'array', items: { $ref: '#/components/schemas/ClientEventSource' } },
      machines: { type: 'object', additionalProperties: { $ref: '#/components/schemas/ClientEventMachine' } },
      sessions: { type: 'array', items: { $ref: '#/components/schemas/ClientEventSession' } },
    }, ['window', 'sources', 'machines', 'sessions']),
    ClientEventRecentItem: object({ harness: { type: 'string' }, event: { type: 'string' }, session: { type: ['string', 'null'] }, time: { type: 'string', format: 'date-time' } }, ['harness', 'event', 'session', 'time']),
    ClientEventRecentResponse: object({ events: { type: 'array', items: { $ref: '#/components/schemas/ClientEventRecentItem' } } }, ['events']),
    ClientEventCapabilitiesResponse: object({
      helper: object({ event_schema: { const: 1 }, events: { type: 'array', items: { type: 'string' } } }, ['event_schema', 'events']),
      server: object({ event_schema: { const: 1 }, remote_tests: { type: 'boolean' } }, ['event_schema', 'remote_tests']),
    }, ['helper', 'server']),
    ClientEventCreateResponse: object({ ok: { const: true }, duplicate: { type: 'boolean' } }, ['ok']),
    I18nCatalogResponse: { type: 'object', additionalProperties: { type: 'string' } },
    TaskGroup: object({
      taskId: { type: 'string' }, requests: { type: 'integer' }, totalTokens: { type: 'integer' },
      firstSeen: { type: 'string', format: 'date-time' }, lastSeen: { type: 'string', format: 'date-time' },
      modelCount: { type: 'integer' }, subagentCount: { type: 'integer' }, compactionCount: { type: 'integer' },
    }, ['taskId', 'requests', 'totalTokens', 'firstSeen', 'lastSeen', 'modelCount', 'subagentCount', 'compactionCount']),
    TaskGroupRequest: object({
      id: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' }, model_id: { type: 'string' },
      tokens_used: { type: 'integer' }, prompt_tokens: { type: 'integer' }, completion_tokens: { type: 'integer' },
      cached_tokens: { type: 'integer' }, request_type: { type: 'string' }, request_source: { type: 'string' },
      is_subagent: { type: 'boolean' }, is_compaction: { type: 'boolean' },
    }, ['id', 'created_at', 'model_id', 'tokens_used', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'request_type', 'request_source', 'is_subagent', 'is_compaction']),
    TaskGroupsResponse: object({ days: { type: 'integer' }, groups: { type: 'array', items: { $ref: '#/components/schemas/TaskGroup' } } }, ['days', 'groups']),
    TaskGroupDetailResponse: object({
      days: { type: 'integer' }, groups: { type: 'array', items: { $ref: '#/components/schemas/TaskGroup' } },
      taskId: { type: 'string' }, requests: { type: 'array', items: { $ref: '#/components/schemas/TaskGroupRequest' } },
    }, ['days', 'groups', 'taskId', 'requests']),
    TaskTreeChild: object({ sessionId: { type: 'string' }, requestCount: { type: 'integer' }, totalTokens: { type: 'integer' }, lastSeen: { type: 'string', format: 'date-time' }, subagent: { type: 'string' } }, ['sessionId', 'requestCount', 'totalTokens', 'lastSeen', 'subagent']),
    TaskTreeRoot: object({
      taskKey: { type: 'string' }, rootLabel: { type: 'string' }, children: { type: 'array', items: { $ref: '#/components/schemas/TaskTreeChild' } },
      totals: object({ requests: { type: 'integer' }, tokens: { type: 'integer' } }, ['requests', 'tokens']),
    }, ['taskKey', 'rootLabel', 'children', 'totals']),
    TaskTreeResponse: object({ days: { type: 'integer' }, taskTree: { type: 'array', items: { $ref: '#/components/schemas/TaskTreeRoot' } } }, ['days', 'taskTree']),
    UserProviderModelsRefreshResponse: object({ success: { const: true }, added: { type: 'integer' }, total: { type: 'integer' } }, ['success', 'added', 'total']),
    DeprecatedRouteError: object({ error: { type: 'string' } }, ['error']),
    PasskeyPublic: object({ credentialID: { type: 'string' }, deviceType: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' } }, ['credentialID', 'deviceType', 'createdAt']),
    PasskeyRegistrationResponse: object({ success: { const: true }, passkey: { $ref: '#/components/schemas/PasskeyPublic' } }, ['success', 'passkey']),
    PasskeyLoginUser: object({ id: { type: 'integer' }, username: { type: 'string' }, email: { type: ['string', 'null'] }, avatar: { type: ['string', 'null'] }, isAdmin: { type: 'boolean' }, balance: { type: 'number' }, refund_balance: { type: 'number' } }, ['id', 'username', 'email', 'avatar', 'isAdmin', 'balance', 'refund_balance']),
    SessionLoginUser: object({ id: { type: 'integer' }, username: { type: 'string' }, email: { type: ['string', 'null'] }, avatar: { type: ['string', 'null'] }, isAdmin: { type: 'boolean' }, balance: { type: 'number' }, refund_balance: { type: 'number' }, needsPasswordSetup: { type: 'boolean' } }, ['id', 'username', 'email', 'avatar', 'isAdmin', 'balance', 'refund_balance']),
    PasskeyLoginResponse: { oneOf: [
      object({ success: { const: true }, require2FA: { const: true }, userId: { type: 'integer' } }, ['success', 'require2FA', 'userId']),
      object({ success: { const: true }, user: { $ref: '#/components/schemas/PasskeyLoginUser' } }, ['success', 'user']),
    ] },
    PasskeyListItem: { $ref: '#/components/schemas/PasskeyPublic' },
    ApiKeyUpdated: object({ id: { type: 'integer' }, name: { type: 'string' }, key_prefix: { type: 'string' }, custom_model_name: { type: 'string' }, permissions: { type: 'array', items: { type: 'string' } }, key_group: { type: ['string', 'null'] } }, ['id', 'name', 'key_prefix', 'custom_model_name', 'permissions', 'key_group']),
    ProviderLookupItem: object({ id: { type: 'string' }, name: { type: 'string' }, base_url: { type: 'string', format: 'uri' }, format: { type: 'string', enum: ['openai', 'anthropic'] } }, ['id', 'name', 'base_url', 'format']),
    ProviderLookupIndexResponse: object({
      providers: { type: 'array', items: { $ref: '#/components/schemas/ProviderLookupItem' } },
      existingIds: { type: 'array', items: { type: 'string' } },
    }, ['providers', 'existingIds']),
    QuickAddProviderResponse: object({
      id: { type: 'string' }, name: { type: 'string' }, base_url: { type: 'string', format: 'uri' },
      format: { type: 'string', enum: ['openai', 'anthropic', 'responses', 'gemini'] }, has_api_key: { type: 'boolean' },
    }, ['id', 'name', 'base_url', 'format', 'has_api_key']),
    UserProviderCreated: object({ success: { const: true }, provider_id: { type: 'string' } }, ['success', 'provider_id']),
    UserProviderPingResponse: object({
      ok: { type: 'boolean' }, latency_ms: { type: ['integer', 'null'] }, url: { type: 'string' },
      note: { type: 'string' }, error: { type: 'string' },
    }, ['ok', 'latency_ms']),
    UserProviderModelBatchDeleteResponse: object({ success: { const: true }, deleted: { type: 'integer' } }, ['success', 'deleted']),
    UserProviderModelBatchUpdateResponse: object({ success: { const: true }, updated: { type: 'integer' } }, ['success', 'updated']),
    UserProviderModel: object({
      id: { type: 'string' }, name: { type: 'string' }, upstream_model_id: nullableString, alias: nullableString,
      series: nullableString, description: nullableString, enabled: { type: 'boolean' },
      input_price_per_1k_tokens: numberOrString, output_price_per_1k_tokens: numberOrString,
      cached_output_price_per_1k_tokens: numberOrString, model_multiplier: numberOrString,
    }, ['id', 'name', 'enabled']),
    UserProviderCatalogItem: object({
      id: nullableString, name: { type: 'string' }, base_url: { type: 'string' }, format: { type: 'string' },
      npm: nullableString, env: { type: 'array', items: { type: 'object', additionalProperties: true } }, doc: { type: 'string' },
    }, ['name', 'base_url', 'format', 'env', 'doc']),
    UserTeamProviderModel: object({
      model_id: { type: 'string' }, name: { type: 'string' }, alias: nullableString,
      series: nullableString, description: nullableString,
      input_price_per_1k_tokens: { type: ['number', 'string', 'null'] }, output_price_per_1k_tokens: { type: ['number', 'string', 'null'] },
      cached_output_price_per_1k_tokens: { type: ['number', 'string', 'null'] }, reference_input_price_per_1k_tokens: { type: ['number', 'string', 'null'] },
      reference_output_price_per_1k_tokens: { type: ['number', 'string', 'null'] }, rate_limit_rpm: { type: ['integer', 'null'] },
      rate_limit_tpm: { type: ['integer', 'string', 'null'] }, icon_url: nullableString, series_icon_url: nullableString,
      created_by: { type: ['integer', 'null'] }, enabled: { type: 'boolean' }, billing_mode: nullableString,
      model_multiplier: { type: ['number', 'string', 'null'] }, completion_multiplier: { type: ['number', 'string', 'null'] },
      thinking_model_id: nullableString, non_thinking_model_id: nullableString, upstream_model_id: nullableString,
      provider_id: { type: 'string' }, provider_name: { type: 'string' }, custom_order: { type: 'boolean' },
      is_hidden: { type: 'boolean' }, is_starred: { type: 'boolean' }, test_ok: { type: ['boolean', 'null'] },
      test_latency_ms: { type: ['number', 'string', 'null'] }, test_tokens_per_second: { type: ['number', 'string', 'null'] },
      test_total_tokens: { type: ['number', 'string', 'null'] }, test_error: nullableString, test_tested_at: nullableString,
    }, ['model_id', 'name', 'provider_id', 'provider_name', 'enabled', 'custom_order', 'is_hidden', 'is_starred']),
    UserTeamProviderModelsResponse: object({
      team_id: { type: 'string' }, provider_id: { type: 'string' }, provider_name: { type: 'string' },
      models: { type: 'array', items: { $ref: '#/components/schemas/UserTeamProviderModel' } },
      pagination: object({ page: { type: 'integer' }, limit: { type: 'integer' }, total: { type: 'integer' }, total_pages: { type: 'integer' }, has_prev: { type: 'boolean' }, has_next: { type: 'boolean' } }, ['page', 'limit', 'total', 'total_pages', 'has_prev', 'has_next']),
    }, ['team_id', 'provider_id', 'provider_name', 'models', 'pagination']),
    UserProviderListItem: object({
      id: { type: 'string' }, name: { type: 'string' },
      format: { type: 'string', enum: ['openai', 'anthropic', 'responses', 'gemini'] },
      created_by: { type: ['integer', 'null'] },
    }, ['id', 'name', 'format', 'created_by']),
    UserProduct: object({
      id: { type: 'integer' }, name: { type: 'string' }, description: nullableString,
      image_url: nullableString, link: nullableString, sort_order: { type: 'integer' },
    }, ['id', 'name', 'sort_order']),
    ProviderTag: object({
      id: { type: 'integer' }, name: { type: 'string' }, color: { type: 'string' },
      sort_order: { type: 'integer' },
    }, ['id', 'name', 'color', 'sort_order']),
    AdminProviderTag: object({
      id: { type: 'integer' }, name: { type: 'string' }, color: { type: 'string' },
      sort_order: { type: 'integer' }, created_at: { type: 'string', format: 'date-time' },
    }, ['id', 'name', 'color', 'sort_order']),
    AdminProviderTagUpdateResponse: object({ id: { type: 'integer' }, name: { type: 'string' }, color: { type: 'string' }, sort_order: { type: 'integer' } }, ['id', 'name', 'color', 'sort_order']),
    UserCodeBalanceItem: object({
      amount: numberOrString, fee_rate: numberOrString, code: { type: 'string' },
      code_amount: numberOrString, net_amount: numberOrString,
    }, ['amount', 'fee_rate', 'code', 'code_amount', 'net_amount']),
    ModelUptimeSummaryItem: object({
      uptime_pct: { type: ['number', 'null'] }, label: { type: 'string' },
      total_success: { type: 'integer' }, total_fail: { type: 'integer' },
      spark: { type: 'array', items: { type: 'string', enum: ['none', 'ok', 'degraded', 'outage'] } },
    }, ['uptime_pct', 'label', 'total_success', 'total_fail', 'spark']),
    ModelUptimeDailyResponse: object({
      days: { type: 'integer' }, granularity: { const: 'day' },
      items: { type: 'object', additionalProperties: { $ref: '#/components/schemas/ModelUptimeSummaryItem' } },
    }, ['days', 'granularity', 'items']),
    ModelUptimeSlotResponse: object({
      days: { const: 1 }, hours: { const: 24 }, slots: { type: 'integer' }, granularity: { const: '15m' },
      items: { type: 'object', additionalProperties: { $ref: '#/components/schemas/ModelUptimeSummaryItem' } },
    }, ['days', 'hours', 'slots', 'granularity', 'items']),
    ModelUptimeDetailPoint: object({
      date: { type: 'string', format: 'date-time' },
      status: { type: 'string', enum: ['none', 'ok', 'degraded', 'outage'] },
      success: { type: 'integer' }, fail: { type: 'integer' },
    }, ['date', 'status', 'success', 'fail']),
    ModelUptimeDailyDetail: object({
      model_id: { type: 'string' }, uptime_pct: { type: ['number', 'null'] },
      label: { type: 'string' }, total_success: { type: 'integer' }, total_fail: { type: 'integer' },
      granularity: { const: 'day' }, days: { type: 'array', items: { $ref: '#/components/schemas/ModelUptimeDetailPoint' } },
    }, ['model_id', 'uptime_pct', 'label', 'total_success', 'total_fail', 'granularity', 'days']),
    ModelUptimeSlotDetail: object({
      model_id: { type: 'string' }, uptime_pct: { type: ['number', 'null'] },
      label: { type: 'string' }, total_success: { type: 'integer' }, total_fail: { type: 'integer' },
      granularity: { const: '15m' }, hours: { const: 24 }, slots: { type: 'integer' },
      days: { type: 'array', items: { $ref: '#/components/schemas/ModelUptimeDetailPoint' } },
    }, ['model_id', 'uptime_pct', 'label', 'total_success', 'total_fail', 'granularity', 'hours', 'slots', 'days']),
    ModelUptimeDetailResponse: {
      oneOf: [
        { $ref: '#/components/schemas/ModelUptimeDailyDetail' },
        { $ref: '#/components/schemas/ModelUptimeSlotDetail' },
      ],
    },
    ModelUptimeResponse: {
      oneOf: [
        { $ref: '#/components/schemas/ModelUptimeDailyResponse' },
        { $ref: '#/components/schemas/ModelUptimeSlotResponse' },
      ],
    },
    TeamQuotaRule: {
      type: 'object',
      properties: {
        id: { type: 'string' }, rule_type: { type: 'string', enum: ['requests', 'tokens'] },
        rule_value: numberOrString, duration_hours: { type: 'number' }, description: { type: 'string' },
      },
      required: ['rule_type'],
      additionalProperties: true,
      description: 'Legacy Team quota rules may omit id/value fields or carry extension fields; newly created rules populate id, rule_value and duration_hours.',
    },
    TeamQuotaRuleCreateRequest: object({
      rule_type: { type: 'string', enum: ['requests', 'tokens'] }, rule_value: numberOrString,
      duration_hours: { type: 'number', exclusiveMinimum: 0 }, description: { type: 'string' },
    }, ['rule_type', 'rule_value', 'duration_hours']),
    TeamQuotaRuleCreated: object({
      id: { type: 'string' }, rule_type: { type: 'string', enum: ['requests', 'tokens'] },
      rule_value: { type: 'number' }, duration_hours: { type: 'number' }, description: { type: 'string' },
    }, ['id', 'rule_type', 'rule_value', 'duration_hours', 'description']),
    TeamRuleDeleteResponse: object({ success: { const: true } }),
    AdminTeamMembersAdded: object({ success: { const: true }, added: { type: 'integer' } }, ['success', 'added']),
    AdminTeamModelsAdded: object({ success: { const: true }, added: { type: 'integer' } }, ['success', 'added']),
    AdminTeamModelUpdated: object({ id: { type: 'integer' }, team_id: { type: 'integer' }, model_id: { type: 'string' }, enabled: { type: 'boolean' }, cleared_keys: { type: 'integer' } }, ['team_id', 'model_id', 'enabled', 'cleared_keys']),
    AdminTeamModelsBatchUpdated: object({ success: { const: true }, updated: { type: 'integer' }, cleared_keys: { type: 'integer' }, modelIds: { type: 'array', items: { type: 'string' } } }, ['success', 'updated', 'cleared_keys', 'modelIds']),
    AdminTeamModelRemoved: object({ success: { const: true }, cleared_keys: { type: 'integer' } }, ['success', 'cleared_keys']),
    AdminMessageStatsSummary: object({
      requests: { type: 'integer' }, analyzed_requests: { type: 'integer' }, total_messages: { type: 'integer' },
      total_characters: { type: 'integer' }, total_lines: { type: 'integer' }, sampled: { type: 'boolean' },
      sample_size: { type: 'integer' }, metadata_requests: { type: 'integer' }, workspace_requests: { type: 'integer' },
      git_requests: { type: 'integer' }, total_tokens: { type: 'number' }, total_cost: { type: 'number' },
      active_days: { type: 'integer' }, first_activity: nullableString, last_activity: nullableString,
      avg_messages: { type: 'number' }, avg_characters: { type: 'number' }, avg_lines: { type: 'number' },
      avg_daily_requests: { type: 'number' }, avg_daily_tokens: { type: 'number' },
      peak_day: { anyOf: [{ type: 'object', properties: { date: { type: 'string' }, requests: { type: 'integer' }, tokens: { type: 'number' } }, required: ['date', 'requests', 'tokens'], additionalProperties: false }, { type: 'null' }] },
      metadata_rate: { type: 'number' }, workspace_rate: { type: 'number' }, git_rate: { type: 'number' },
    }),
    AdminMessageStatsResponse: object({
      version: { const: 1 }, summary: { $ref: '#/components/schemas/AdminMessageStatsSummary' },
      by_source: { type: 'array', items: { type: 'object', properties: { request_source: { type: 'string' }, requests: { type: 'integer' }, messages: { type: 'integer' }, characters: { type: 'integer' }, tokens: { type: 'number' }, cost: { type: 'number' }, metadata_requests: { type: 'integer' }, workspace_requests: { type: 'integer' }, git_requests: { type: 'integer' } }, required: ['request_source', 'requests', 'messages', 'characters', 'tokens', 'cost', 'metadata_requests', 'workspace_requests', 'git_requests'], additionalProperties: false } },
      by_block: { type: 'array', items: { type: 'object', properties: { block: { type: 'string' }, requests: { type: 'integer' }, occurrences: { type: 'integer' }, tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['block', 'requests', 'occurrences', 'tokens', 'cost'], additionalProperties: false } },
      by_workspace: { type: 'array', items: { type: 'object', properties: { workspace_path: { type: 'string' }, requests: { type: 'integer' }, tokens: { type: 'number' }, cost: { type: 'number' }, characters: { type: 'integer' }, sources: { type: 'object', additionalProperties: { type: 'number' } } }, required: ['workspace_path', 'requests', 'tokens', 'cost', 'characters', 'sources'], additionalProperties: false } },
      daily: { type: 'array', items: { type: 'object', properties: { date: { type: 'string' }, requests: { type: 'integer' }, messages: { type: 'integer' }, characters: { type: 'integer' }, tokens: { type: 'number' }, cost: { type: 'number' }, metadata_requests: { type: 'integer' }, workspace_requests: { type: 'integer' }, git_requests: { type: 'integer' } }, required: ['date', 'requests', 'messages', 'characters', 'tokens', 'cost', 'metadata_requests', 'workspace_requests', 'git_requests'], additionalProperties: false } },
    }, ['version', 'summary', 'by_source', 'by_block', 'by_workspace', 'daily']),
    LatencyPercentiles: object({ p50: { type: ['number', 'null'] }, p75: { type: ['number', 'null'] }, p95: { type: ['number', 'null'] }, p99: { type: ['number', 'null'] } }, ['p50', 'p75', 'p95', 'p99']),
    LatencySummary: object({
      requests: { type: 'integer' }, measuredRequests: { type: 'integer' }, coverage: { type: 'number' },
      ttft: { $ref: '#/components/schemas/LatencyPercentiles' }, e2e: { $ref: '#/components/schemas/LatencyPercentiles' },
      tpot: { $ref: '#/components/schemas/LatencyPercentiles' }, outputTps: { $ref: '#/components/schemas/LatencyPercentiles' },
      upstreamProcessing: { $ref: '#/components/schemas/LatencyPercentiles' }, upstreamProcessingAvg: { type: ['number', 'null'] },
      cacheHitRate: { type: ['number', 'null'] },
      tpsThresholds: object({ ge50: { type: ['number', 'null'] }, ge80: { type: ['number', 'null'] }, ge90: { type: ['number', 'null'] }, ge100: { type: ['number', 'null'] } }, ['ge50', 'ge80', 'ge90', 'ge100']),
    }, ['requests', 'measuredRequests', 'coverage', 'ttft', 'e2e', 'tpot', 'outputTps', 'upstreamProcessing', 'upstreamProcessingAvg', 'cacheHitRate', 'tpsThresholds']),
    LatencyGroup: object({
      id: { type: ['string', 'null'] }, name: nullableString, requests: { type: 'integer' }, measuredRequests: { type: 'integer' }, coverage: { type: 'number' },
      ttft: { $ref: '#/components/schemas/LatencyPercentiles' }, e2e: { $ref: '#/components/schemas/LatencyPercentiles' },
      tpot: { $ref: '#/components/schemas/LatencyPercentiles' }, outputTps: { $ref: '#/components/schemas/LatencyPercentiles' }, cacheHitRate: { type: ['number', 'null'] },
    }, ['requests', 'measuredRequests', 'coverage', 'ttft', 'e2e', 'tpot', 'outputTps', 'cacheHitRate']),
    LatencyDaily: object({ date: { type: 'string' }, requests: { type: 'integer' }, measuredRequests: { type: 'integer' }, ttft: { $ref: '#/components/schemas/LatencyPercentiles' }, e2e: { $ref: '#/components/schemas/LatencyPercentiles' }, outputTps: { $ref: '#/components/schemas/LatencyPercentiles' } }, ['date', 'requests', 'measuredRequests', 'ttft', 'e2e', 'outputTps']),
    LatencyRateLimit: object({ providerId: { type: ['string', 'null'] }, providerName: nullableString, rateLimit: { type: ['object', 'null'], additionalProperties: true }, serviceTier: nullableString, observedAt: { type: ['string', 'null'], format: 'date-time' } }, ['providerId', 'providerName', 'rateLimit', 'serviceTier', 'observedAt']),
    LatencyStatsResponse: object({
      window: object({ start: { type: 'string', format: 'date' }, end: { type: 'string', format: 'date' }, days: { type: 'integer' }, requestedDays: { type: 'integer' }, clipped: { type: 'boolean' }, maxDays: { type: 'integer' }, timezone: { const: 'Asia/Shanghai' } }, ['start', 'end', 'days', 'requestedDays', 'clipped', 'maxDays', 'timezone']),
      coverage: object({ totalRequests: { type: 'integer' }, measuredRequests: { type: 'integer' }, rate: { type: 'number' } }, ['totalRequests', 'measuredRequests', 'rate']),
      summary: { $ref: '#/components/schemas/LatencySummary' },
      byModel: { type: 'array', items: { $ref: '#/components/schemas/LatencyGroup' } }, byProvider: { type: 'array', items: { $ref: '#/components/schemas/LatencyGroup' } },
      daily: { type: 'array', items: { $ref: '#/components/schemas/LatencyDaily' } }, rateLimits: { type: 'array', items: { $ref: '#/components/schemas/LatencyRateLimit' } },
      generatedAt: { type: 'string', format: 'date-time' }, rateLimitNote: nullableString,
    }, ['window', 'coverage', 'summary', 'byModel', 'byProvider', 'daily', 'rateLimits', 'generatedAt', 'rateLimitNote']),
    ProviderQuotaHistoryItem: object({
      observation_id: { type: 'integer' }, provider_id: { type: 'string' }, provider_name: nullableString,
      account_id: { type: 'integer' }, label: nullableString, kind: { type: ['string', 'null'] },
      unit: { type: ['string', 'null'] }, window_key: { type: ['string', 'null'] },
      resets_at: { type: ['string', 'null'], format: 'date-time' }, observed_at: { type: 'string', format: 'date-time' },
      status: { type: 'string' }, checked_at: { type: 'string', format: 'date-time' },
      total: { type: ['number', 'null'] }, used: { type: ['number', 'null'] }, remaining: { type: ['number', 'null'] },
      used_percent: { type: ['number', 'null'] },
    }, ['observation_id', 'provider_id', 'account_id', 'total', 'used', 'remaining', 'used_percent']),
    ProviderQuotaHistoryResponse: object({ rows: { type: 'array', items: { $ref: '#/components/schemas/ProviderQuotaHistoryItem' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, ['rows', 'total', 'page', 'limit']),
    ProviderQuotaQuality: { type: 'object', properties: { cached: { type: ['boolean', 'null'] }, source: { type: ['string', 'null'] }, precision: { type: ['string', 'number', 'null'] }, event: nullableString, last_event: nullableString, interval_start: nullableString, interval_end: nullableString, last_resets_at: nullableString, gap_count: { type: ['number', 'null'] }, reset_count: { type: ['number', 'null'] }, unknown_used: { type: ['boolean', 'null'] }, legacy: { type: ['boolean', 'null'] }, duplicate_sample: { type: ['boolean', 'null'] }, correction: { type: ['boolean', 'null'] }, percent_change_unavailable: { type: 'boolean' } }, additionalProperties: false },
    ProviderQuotaItem: object({
      provider_id: { type: 'string' }, provider_name: nullableString, account_id: { type: 'integer' }, label: nullableString,
      kind: { type: ['string', 'null'] }, unit: { type: ['string', 'null'] }, window_key: { type: ['string', 'null'] },
      resets_at: { type: ['string', 'null'], format: 'date-time' }, observed_at: { type: ['string', 'null'], format: 'date-time' },
      status: { type: 'string' }, last_attempt_at: { type: ['string', 'null'], format: 'date-time' }, last_attempt_status: nullableString,
      checked_at: { type: ['string', 'null'], format: 'date-time' }, date: { type: 'string', format: 'date' },
      total: { type: ['number', 'null'] }, used: { type: ['number', 'null'] }, remaining: { type: ['number', 'null'] }, used_percent: { type: ['number', 'null'] },
      observed_consumption: { type: ['number', 'null'] }, anomaly_count: { type: ['number', 'null'] }, sample_count: { type: ['number', 'null'] }, success_count: { type: ['number', 'null'] }, failure_count: { type: ['number', 'null'] }, percent_change: { type: ['number', 'null'] },
      quality: { anyOf: [{ $ref: '#/components/schemas/ProviderQuotaQuality' }, { type: 'null' }] }, stale: { type: 'boolean' }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' },
    }, ['provider_id', 'account_id']),
    ProviderQuotaGroup: object({ kind: { type: 'string' }, unit: nullableString, window_key: nullableString, accounts: { type: 'integer' }, total: { type: ['number', 'null'] }, used: { type: ['number', 'null'] }, remaining: { type: ['number', 'null'] }, aggregatable: { type: 'boolean' }, observed_consumption: { type: ['number', 'null'] } }, ['kind', 'unit', 'window_key', 'accounts', 'total', 'used', 'remaining', 'aggregatable', 'observed_consumption']),
    ProviderQuotaCoverage: object({ start: { type: 'string', format: 'date' }, end: { type: 'string', format: 'date' }, timezone: { const: 'Asia/Shanghai' }, first_observed_at: { type: ['string', 'null'], format: 'date-time' }, started_at: { type: ['string', 'null'], format: 'date-time' }, last_observed_at: { type: ['string', 'null'], format: 'date-time' }, gaps: { type: 'integer' }, gap_threshold_hours: { type: 'integer' }, gap_semantics: { type: 'string' }, samples: { type: 'number' }, usage_source: { type: 'string' }, usage_complete: { type: 'boolean' }, caveats: { type: 'array', items: { type: 'string' } } }, ['start', 'end', 'timezone', 'gaps', 'gap_threshold_hours', 'gap_semantics', 'samples', 'usage_source', 'usage_complete', 'caveats']),
    ProviderQuotaOverviewResponse: object({ summary: object({ accounts: { type: 'integer' }, providers: { type: 'integer' }, success: { type: 'integer' }, failed: { type: 'integer' }, stale: { type: 'integer' }, low: { type: 'integer' } }, ['accounts', 'providers', 'success', 'failed', 'stale', 'low']), groups: { type: 'array', items: { $ref: '#/components/schemas/ProviderQuotaGroup' } }, accounts: { type: 'array', items: { $ref: '#/components/schemas/ProviderQuotaItem' } }, trend: { type: 'array', items: { $ref: '#/components/schemas/ProviderQuotaItem' } }, usage_trend: { type: 'array', items: { type: 'object', properties: { provider_id: { type: 'string' }, date: { type: 'string', format: 'date' }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['provider_id', 'date', 'requests', 'tokens', 'cost'], additionalProperties: false } }, coverage: { $ref: '#/components/schemas/ProviderQuotaCoverage' } }, ['summary', 'groups', 'accounts', 'trend', 'usage_trend', 'coverage']),
    MultiDimensionUsageResponse: object({ data_source: { type: 'string', enum: ['usage', 'association'] }, provider_quota: { $ref: '#/components/schemas/ProviderQuotaOverviewResponse' }, quota_context: { const: 'independent_provider_accounts_not_additive' }, quota_mode: { const: 'member_estimate' }, quota_estimates: { type: 'array', items: { type: 'object', properties: { user_id: { type: ['integer', 'string', 'null'] }, user_name: { type: 'string' }, category_dimensions: { type: 'array', items: { type: 'string' } }, category_values: { type: 'array', items: { type: ['integer', 'string', 'null'] } }, category_labels: { type: 'array', items: { type: 'string' } }, kind: { type: 'string' }, unit: { type: 'string' }, window_key: { type: 'string' }, estimated_percent: { type: 'number' }, estimated_value: { type: 'number' }, actual_provider_value: { type: 'number' }, actual_provider_total: { type: 'number' }, provider_id: { type: 'string' }, provider_name: { type: 'string' }, providers: { type: 'array', items: { type: 'string' } }, share_basis: { type: 'string' }, share_label: { type: 'string' }, method: { const: 'provider_usage_share_estimate' }, caveat: { type: 'string' } }, required: ['user_id', 'user_name', 'category_dimensions', 'category_values', 'category_labels', 'kind', 'unit', 'window_key', 'estimated_percent', 'estimated_value', 'actual_provider_value', 'actual_provider_total', 'provider_id', 'provider_name', 'providers', 'share_basis', 'share_label', 'method', 'caveat'], additionalProperties: false } }, quota_estimate_status: { type: 'string', enum: ['ok', 'truncated'] }, quota_estimate_caveat: { type: 'string' }, dimensions: { type: 'array', items: { type: 'string' } }, metric: { type: 'string', enum: ['requests', 'tokens', 'cost'] }, rows: { type: 'array', items: { type: 'object', properties: { labels: { type: 'array', items: { type: ['string', 'number', 'null'] } }, values: { type: 'array', items: { type: ['string', 'number', 'null'] } }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['labels', 'values', 'requests', 'tokens', 'cost'], additionalProperties: false } } }, ['dimensions', 'metric', 'rows']),
    MultiDimensionQuotaRow: object({ labels: { type: 'array', items: { type: ['string', 'number', 'null'] } }, values: { type: 'array', items: { type: ['string', 'number', 'null'] } }, value: { type: ['number', 'null'] }, kind: { type: 'string' }, unit: nullableString, window_key: nullableString, account_id: { type: ['integer', 'string', 'null'] }, account_ids: { type: 'array', items: { type: ['integer', 'string'] } }, aggregatable: { type: 'boolean' }, observed_at: { type: ['string', 'null'], format: 'date-time' }, status: { type: 'string' }, quality: { anyOf: [{ $ref: '#/components/schemas/ProviderQuotaQuality' }, { type: 'null' }] }, coverage: object({ start: { type: 'string', format: 'date' }, end: { type: 'string', format: 'date' } }, ['start', 'end']) }, ['labels', 'values', 'value', 'kind', 'unit', 'window_key', 'account_id', 'account_ids', 'aggregatable', 'observed_at', 'status', 'coverage']),
    MultiDimensionQuotaResponse: object({ dimensions: { type: 'array', items: { type: 'string' } }, metric: { type: 'string', enum: ['total', 'used', 'remaining', 'used_percent', 'observed_consumption', 'percent_change'] }, data_source: { const: 'quota' }, rows: { type: 'array', items: { $ref: '#/components/schemas/MultiDimensionQuotaRow' } }, provider_quota: { $ref: '#/components/schemas/ProviderQuotaOverviewResponse' }, coverage: { $ref: '#/components/schemas/ProviderQuotaCoverage' } }, ['dimensions', 'metric', 'data_source', 'rows', 'provider_quota', 'coverage']),
    UsageSourceSummary: object({ total_requests: { type: 'number' }, known_requests: { type: 'number' }, unknown_requests: { type: 'number' }, identified_rate: { type: 'number' }, active_sources: { type: 'integer' } }, ['total_requests', 'known_requests', 'unknown_requests', 'identified_rate', 'active_sources']),
    UsageSourceStatsItem: object({ request_source: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, prompt_tokens: { type: 'number' }, completion_tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' }, avg_latency: { type: ['number', 'null'] }, share_requests: { type: 'number' }, share_tokens: { type: 'number' }, share_cost: { type: 'number' } }, ['request_source', 'requests', 'tokens', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'cost', 'avg_latency', 'share_requests', 'share_tokens', 'share_cost']),
    UserStatsResponse: object({
      daily: { type: 'array', items: { type: 'object', properties: { date: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, prompt_tokens: { type: 'number' }, completion_tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' }, avg_latency: { type: 'number' } }, required: ['date', 'requests', 'tokens', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      byModel: { type: 'array', items: { type: 'object', properties: { model_id: nullableString, model_name: nullableString, requests: { type: 'number' }, tokens: { type: 'number' }, prompt_tokens: { type: 'number' }, completion_tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' }, avg_latency: { type: 'number' } }, required: ['requests', 'tokens', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      hourly: { type: 'array', items: { type: 'object', properties: { hour: { type: 'integer' }, requests: { type: 'number' }, tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['hour', 'requests', 'tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      byApiKey: { type: 'array', items: { type: 'object', properties: { key_id: { type: 'integer' }, key_name: nullableString, key_prefix: nullableString, requests: { type: 'number' }, tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['key_id', 'requests', 'tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      bySource: { type: 'array', items: { $ref: '#/components/schemas/UsageSourceStatsItem' } },
      dailyBySource: { type: 'array', items: { type: 'object', properties: { date: { type: 'string' }, request_source: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['date', 'request_source', 'requests', 'tokens', 'cost'], additionalProperties: false } },
      bySourceModel: { type: 'array', items: { type: 'object', properties: { request_source: { type: 'string' }, model_id: nullableString, model_name: nullableString, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['request_source', 'requests', 'tokens', 'cost'], additionalProperties: false } },
      byPlugin: { type: 'array', items: { type: 'object', properties: { plugin_dim: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['plugin_dim', 'requests', 'tokens', 'cost'], additionalProperties: false } },
      sourceSummary: { $ref: '#/components/schemas/UsageSourceSummary' },
      summary: object({ total_requests: { type: 'number' }, total_tokens: { type: 'number' }, total_prompt_tokens: { type: 'number' }, total_completion_tokens: { type: 'number' }, total_cached_tokens: { type: 'number' }, total_cost: { type: 'number' }, avg_latency: { type: ['number', 'null'] }, first_request: { type: ['string', 'null'], format: 'date-time' }, last_request: { type: ['string', 'null'], format: 'date-time' }, known_requests: { type: 'number' }, unknown_requests: { type: 'number' }, identified_rate: { type: 'number' }, active_sources: { type: 'integer' } }, ['total_requests', 'total_tokens', 'total_prompt_tokens', 'total_completion_tokens', 'total_cached_tokens', 'total_cost']),
    }, ['daily', 'byModel', 'hourly', 'byApiKey', 'bySource', 'dailyBySource', 'bySourceModel', 'byPlugin', 'sourceSummary', 'summary']),
    AdminStatsResponse: object({
      users: { type: 'integer' }, models: { type: 'integer' }, apiKeys: { type: 'integer' }, days: { type: ['integer', 'null'] },
      range: { oneOf: [object({ start: { type: 'string', format: 'date' }, end: { type: 'string', format: 'date' } }, ['start', 'end']), object({ days: { type: 'integer' } }, ['days'])] },
      daily: { type: 'array', items: { type: 'object', properties: { date: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, prompt_tokens: { type: 'number' }, completion_tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' }, suspected_compaction_boundary: { type: 'boolean' } }, required: ['date', 'requests', 'tokens', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      byModel: { type: 'array', items: { type: 'object', properties: { model_id: { type: 'string' }, model_name: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['model_id', 'model_name', 'requests', 'tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      byProvider: { type: 'array', items: { type: 'object', properties: { provider: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['provider', 'requests', 'tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      bySource: { type: 'array', items: { $ref: '#/components/schemas/UsageSourceStatsItem' } },
      dailyBySource: { type: 'array', items: { type: 'object', properties: { date: { type: 'string' }, request_source: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['date', 'request_source', 'requests', 'tokens', 'cost'], additionalProperties: false } },
      bySourceModel: { type: 'array', items: { type: 'object', properties: { request_source: { type: 'string' }, model_id: nullableString, model_name: nullableString, requests: { type: 'number' }, tokens: { type: 'number' }, cost: { type: 'number' } }, required: ['request_source', 'requests', 'tokens', 'cost'], additionalProperties: false } },
      byUser: { type: 'array', items: { type: 'object', properties: { user_id: { type: 'integer' }, user_name: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' }, avg_latency: { type: 'number' } }, required: ['user_id', 'user_name', 'requests', 'tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      byTeam: { type: 'array', items: { type: 'object', properties: { team_id: { type: ['integer', 'null'] }, team_name: { type: 'string' }, requests: { type: 'number' }, tokens: { type: 'number' }, cached_tokens: { type: 'number' }, cost: { type: 'number' }, avg_latency: { type: 'number' } }, required: ['team_id', 'team_name', 'requests', 'tokens', 'cached_tokens', 'cost'], additionalProperties: false } },
      sourceSummary: { $ref: '#/components/schemas/UsageSourceSummary' },
    }, ['users', 'models', 'apiKeys', 'days', 'range', 'daily', 'byModel', 'byProvider', 'bySource', 'dailyBySource', 'bySourceModel', 'byUser', 'byTeam', 'sourceSummary']),
    BalanceGroup: object({
      id: { type: 'integer' }, name: { type: 'string' }, description: nullableString,
      rules: { type: 'array', items: { $ref: '#/components/schemas/TeamQuotaRule' } },
    }, ['id', 'name', 'rules']),
    UserBalance: object({
      balance: { type: 'number' }, refund_balance: { type: 'number' },
      rate_limit_rpm: { type: 'integer' }, rate_limit_tpm: { type: 'integer' },
      group: { anyOf: [{ $ref: '#/components/schemas/UserBalanceGroup' }, { type: 'null' }] },
    }, ['balance', 'refund_balance', 'rate_limit_rpm', 'rate_limit_tpm', 'group']),
  };
}

function managementSuccessStatus(operationId) {
  if (operationId.startsWith('admin.userGroups.') || operationId.startsWith('admin.userGroupRules.')) return 410;
  return operationId === 'user.keyTags.create' ? 201 : 200;
}

function managementResponseSchema(operationId) {
  const schemas = {
    'user.apiKeys.list': { type: 'array', items: { $ref: '#/components/schemas/ApiKeyListItem' } },
    'user.apiKeys.create': { $ref: '#/components/schemas/ApiKeyCreated' },
    'user.apiKeys.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.apiKeys.byId.update': { $ref: '#/components/schemas/ApiKeyUpdated' },
    'user.apiKeys.byId.members.me.delete': { $ref: '#/components/schemas/ApiKeyMemberLeft' },
    'admin.users.list': { oneOf: [{ type: 'array', items: { $ref: '#/components/schemas/AdminUser' } }, { $ref: '#/components/schemas/AdminUsersPage' }] },
    'admin.databaseStats.list': { $ref: '#/components/schemas/DatabaseStatsResponse' },
    'wellKnown.oauthAuthorizationServer.list': { $ref: '#/components/schemas/OAuthAuthorizationServerMetadata' },
    'oauth.device.code.create': { $ref: '#/components/schemas/OAuthDeviceCodeResponse' },
    'oauth.githubActions.create': { $ref: '#/components/schemas/OAuthAccessTokenResponse' },
    'oauth.authorizations.list': { $ref: '#/components/schemas/OAuthAuthorizationsResponse' },
    'oauth.authorize.info.list': { $ref: '#/components/schemas/OAuthAuthorizeInfo' },
    'oauth.authorizations.revoke': { $ref: '#/components/schemas/OAuthActionResponse' },
    'oauth.desktopSession.create': { $ref: '#/components/schemas/OAuthDesktopSessionResponse' },
    'oauth.revoke': { $ref: '#/components/schemas/OAuthRevokeResponse' },
    'oauth.device.authorize.create': { type: 'string', description: 'Returns a short plain-text authorization result for the device-code approval page.' },
    'admin.exportUsage': { $ref: '#/components/schemas/AdminUsageExportResponse' },
    'auth.login.2fa.create': { $ref: '#/components/schemas/SessionLoginUser' },
    'auth.login.create': { $ref: '#/components/schemas/AuthLoginResponse' },
    'auth.feishu.bind.create': { type: 'object', properties: { success: { const: true }, needsPasswordSetup: { type: 'boolean' }, redirect: { type: 'string', enum: ['/set-password', '/console'] } }, required: ['success', 'needsPasswordSetup', 'redirect'], additionalProperties: false },
    'admin.fetchProxiesUrl': { $ref: '#/components/schemas/ProxyUrlImportResponse' },
    'admin.models.list': { $ref: '#/components/schemas/AdminModelsResponse' },
    'admin.importCodex': { $ref: '#/components/schemas/ProviderImportResponse' },
    'admin.importGrok': { $ref: '#/components/schemas/ProviderImportResponse' },
    'admin.importOpencode': { $ref: '#/components/schemas/ProviderImportResponse' },
    'playground.thinkingCapabilities.list': { $ref: '#/components/schemas/ThinkingCapabilitiesResponse' },
    'playground.diagnose.list': { $ref: '#/components/schemas/PlaygroundDiagnoseResponse' },
    'playground.chat.create': { $ref: '#/components/schemas/PlaygroundChatResponse' },
    'gateway.models.list': { $ref: '#/components/schemas/OpenAIModelsResponse' },
    'models.list.alias': { $ref: '#/components/schemas/OpenAIModelsResponse' },
    'v1beta.models.list': { $ref: '#/components/schemas/GeminiModelsResponse' },
    'v1beta.models.list2': { oneOf: [{ $ref: '#/components/schemas/GeminiModelsResponse' }, { $ref: '#/components/schemas/GeminiModel' }] },
    'interactions.byId.get': { $ref: '#/components/schemas/InteractionRecord' },
    'interactions.byId.delete': { $ref: '#/components/schemas/InteractionMutationResponse' },
    'interactions.byId.cancel': { $ref: '#/components/schemas/InteractionMutationResponse' },
    'interactions.create': { type: 'object', additionalProperties: true, description: 'Open interaction response envelope. Fields vary by model/provider; when stream=true, events use the Interactions SSE protocol.' },
    'v1beta.interactions.byId.get': { $ref: '#/components/schemas/InteractionRecord' },
    'v1beta.interactions.byId.delete': { $ref: '#/components/schemas/InteractionMutationResponse' },
    'v1beta.interactions.byId.cancel': { $ref: '#/components/schemas/InteractionMutationResponse' },
    'v1beta.interactions.create': { type: 'object', additionalProperties: true, description: 'Open interaction response envelope. Fields vary by model/provider; when stream=true, events use the Interactions SSE protocol.' },
    'models.create': { type: 'object', additionalProperties: true, description: 'Open Gemini model-action response. The response shape depends on the model method (countTokens, generateContent or streamGenerateContent).' },
    'v1beta.models.create': { type: 'object', additionalProperties: true, description: 'Open Gemini model-action response. The response shape depends on the model method (countTokens, generateContent or streamGenerateContent).' },
    'user.docsContent.list': { type: 'object', additionalProperties: true, description: 'User-configurable documentation content; keys and values are dynamic.' },
    'oauth.token.create': { oneOf: [
      { $ref: '#/components/schemas/OAuthAccessTokenResponse' },
      { $ref: '#/components/schemas/OAuthTokenPairResponse' },
      { $ref: '#/components/schemas/OAuthTokenErrorResponse' },
    ] },
    'user.apiKeys.byId.schedule.list': { $ref: '#/components/schemas/ApiKeySchedule' },
    'user.apiKeys.byId.schedule.update': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.apiKeys.byId.signature.list': { $ref: '#/components/schemas/KeySignature' },
    'user.apiKeys.byId.signature.update': { $ref: '#/components/schemas/KeySignatureUpdated' },
    'user.currentModel.list': { $ref: '#/components/schemas/CurrentModelResponse' },
    'user.currentModel.update': { $ref: '#/components/schemas/CurrentModelUpdateResponse' },
    'user.apiKeys.byId.members.create': { $ref: '#/components/schemas/ApiKeyMemberCreated' },
    'user.apiKeys.byId.members.byUserId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.apiKeys.reorder': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.apiKeys.byId.harnessModels.update': { $ref: '#/components/schemas/ApiKeyModelsUpdateResponse' },
    'user.usage.create': { $ref: '#/components/schemas/CcSwitchUsageResponse' },
    'user.providers.create': { $ref: '#/components/schemas/UserProviderCreated' },
    'user.providers.byId.refreshModels': { $ref: '#/components/schemas/UserProviderModelsRefreshResponse' },
    'user.providers.byId.update': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.providers.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.providers.byId.ping': { $ref: '#/components/schemas/UserProviderPingResponse' },
    'user.providers.lookupIndex.list': { type: 'array', items: { $ref: '#/components/schemas/UserProviderCatalogItem' } },
    'user.providers.lookup.byName.get': { $ref: '#/components/schemas/UserProviderCatalogItem' },
    'user.providers.byId.models.list': { type: 'array', items: { $ref: '#/components/schemas/UserProviderModel' } },
    'user.team.byTeamId.provider.byProviderId.models.list': { $ref: '#/components/schemas/UserTeamProviderModelsResponse' },
    'user.providers.byProviderId.models.byModelId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.providers.byProviderId.models.batchDelete': { $ref: '#/components/schemas/UserProviderModelBatchDeleteResponse' },
    'user.providers.byProviderId.models.batchUpdate': { $ref: '#/components/schemas/UserProviderModelBatchUpdateResponse' },
    'admin.users.byId.codeBalances.list': { type: 'array', items: { $ref: '#/components/schemas/AdminUserCodeBalanceItem' } },
    'admin.products.list': { type: 'array', items: { $ref: '#/components/schemas/AdminProduct' } },
    'admin.products.create': { $ref: '#/components/schemas/AdminProduct' },
    'admin.products.byId.update': { $ref: '#/components/schemas/AdminProduct' },
    'admin.products.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.products.batchDelete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.seriesIcons.list': { type: 'array', items: { $ref: '#/components/schemas/AdminSeriesIcon' } },
    'cache.status.list': { $ref: '#/components/schemas/CacheStatusResponse' },
    'cache.reset': { $ref: '#/components/schemas/CacheResetResponse' },
    'admin.seriesIcons.create': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.usageLogs.list': { $ref: '#/components/schemas/AdminUsageLogsResponse' },
    'admin.stats.multi.filters.list': { $ref: '#/components/schemas/AdminStatsFiltersResponse' },
    'admin.stats.multi.list': { $ref: '#/components/schemas/AdminMultiStatsResponse' },
    'playground.history.list': { $ref: '#/components/schemas/PlaygroundHistoryResponse' },
    'playground.history.byId.get': { $ref: '#/components/schemas/PlaygroundHistoryRecord' },
    'playground.history.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.policyRole.list': { $ref: '#/components/schemas/UserPolicyRoleResponse' },
    'user.policies.blocks.list': { type: 'array', items: { $ref: '#/components/schemas/UserPolicyBlock' } },
    'user.policyAppeals.list': { type: 'array', items: { $ref: '#/components/schemas/UserPolicyAppeal' } },
    'user.policyAppeals.create': { $ref: '#/components/schemas/UserPolicyAppeal' },
    'user.policyApprovals.byId.get': { $ref: '#/components/schemas/UserPolicyApproval' },
    'user.policies.mine.list': { $ref: '#/components/schemas/UserPolicyMineResponse' },
    'user.contextPressure.list': { $ref: '#/components/schemas/UserContextPressureResponse' },
    'user.leaderboard.list': { $ref: '#/components/schemas/UserLeaderboardResponse' },
    'user.projectStats.list': { $ref: '#/components/schemas/UserProjectStatsResponse' },
    'admin.customInstructions.list': { $ref: '#/components/schemas/AdminCustomInstructionsResponse' },
    'admin.customInstructions.byFingerprint.get': { $ref: '#/components/schemas/AdminCustomInstructionDetail' },
    'user.auditLogs.list': { $ref: '#/components/schemas/UserAuditLogsResponse' },
    'user.avatar.create': { $ref: '#/components/schemas/UserAvatarUploadResponse' },
    'user.myProviders.list': { type: 'array', items: { $ref: '#/components/schemas/UserOwnedProvider' } },
    'setup.status.list': { $ref: '#/components/schemas/SetupStatusResponse' },
    'setup.edition.create': { $ref: '#/components/schemas/SetupEditionResponse' },
    'setup.mode.create': { type: 'object', properties: { success: { const: true }, authMode: { type: 'string', enum: ['feishu', 'passport'] } }, required: ['success', 'authMode'], additionalProperties: false },
    'setup.admin.create': { $ref: '#/components/schemas/SetupAdminResponse' },
    'admin.messageStats.list': { $ref: '#/components/schemas/AdminMessageStatsResponse' },
    'user.messageStats.list': { $ref: '#/components/schemas/AdminMessageStatsResponse' },
    'admin.stats.latency.list': { $ref: '#/components/schemas/LatencyStatsResponse' },
    'admin.stats.list': { $ref: '#/components/schemas/AdminStatsResponse' },
    'user.stats.list': { $ref: '#/components/schemas/UserStatsResponse' },
    'user.stats.latency.list': { $ref: '#/components/schemas/LatencyStatsResponse' },
    'admin.stats.providerQuota.history.list': { $ref: '#/components/schemas/ProviderQuotaHistoryResponse' },
    'user.stats.providerQuota.history.list': { $ref: '#/components/schemas/ProviderQuotaHistoryResponse' },
    'admin.stats.providerQuota.list': { $ref: '#/components/schemas/ProviderQuotaOverviewResponse' },
    'user.stats.providerQuota.list': { $ref: '#/components/schemas/ProviderQuotaOverviewResponse' },
    'admin.stats.multiDimension.list': { oneOf: [{ $ref: '#/components/schemas/MultiDimensionUsageResponse' }, { $ref: '#/components/schemas/MultiDimensionQuotaResponse' }] },
    'user.stats.multiDimension.list': { oneOf: [{ $ref: '#/components/schemas/MultiDimensionUsageResponse' }, { $ref: '#/components/schemas/MultiDimensionQuotaResponse' }] },
    'admin.teams.list': { type: 'array', items: { $ref: '#/components/schemas/AdminTeam' } },
    'admin.teams.create': { $ref: '#/components/schemas/AdminTeam' },
    'admin.teams.byId.update': { $ref: '#/components/schemas/AdminTeam' },
    'admin.teams.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.teams.byId.setFrontier.update': { $ref: '#/components/schemas/AdminTeam' },
    'admin.teams.byId.members.create': { $ref: '#/components/schemas/AdminTeamMembersAdded' },
    'admin.teams.byId.members.byUserId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.teams.byId.models.create': { $ref: '#/components/schemas/AdminTeamModelsAdded' },
    'admin.teams.byId.models.byModelId.update': { $ref: '#/components/schemas/AdminTeamModelUpdated' },
    'admin.teams.byId.models.batch': { $ref: '#/components/schemas/AdminTeamModelsBatchUpdated' },
    'admin.teams.byId.models.byModelId.delete': { $ref: '#/components/schemas/AdminTeamModelRemoved' },
    'admin.providerTags.list': { type: 'array', items: { $ref: '#/components/schemas/AdminProviderTag' } },
    'admin.providerTags.create': { $ref: '#/components/schemas/AdminProviderTagUpdateResponse' },
    'admin.providerTags.byId.update': { $ref: '#/components/schemas/AdminProviderTagUpdateResponse' },
    'admin.providerTags.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.providerTags.reorder': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.teams.byId.members.list': { type: 'array', items: { $ref: '#/components/schemas/TeamMember' } },
    'admin.teams.byId.models.list': { type: 'array', items: { $ref: '#/components/schemas/TeamModelListItem' } },
    'admin.teams.byId.rules.list': { type: 'array', items: { $ref: '#/components/schemas/TeamQuotaRule' } },
    'admin.teams.byId.rules.create': { $ref: '#/components/schemas/TeamQuotaRuleCreated' },
    'admin.teams.byId.rules.byRuleId.delete': { $ref: '#/components/schemas/TeamRuleDeleteResponse' },
    'user.usage.list': { type: 'array', items: { $ref: '#/components/schemas/DailyUsageItem' } },
    'user.balance.list': { $ref: '#/components/schemas/UserBalance' },
    'user.models.list': { type: 'array', items: { $ref: '#/components/schemas/UserModelListItem' } },
    'user.myTeamModels.list': { type: 'array', items: { $ref: '#/components/schemas/UserOwnedModelListItem' } },
    'user.models.create': { $ref: '#/components/schemas/UserModelCreated' },
    'user.models.byId.update': { $ref: '#/components/schemas/UserModelMutationResult' },
    'user.models.byId.delete': { $ref: '#/components/schemas/UserModelMutationResult' },
    'user.models.byId.publish': { $ref: '#/components/schemas/UserModelMutationResult' },
    'user.myTeamModels.batchDelete': { $ref: '#/components/schemas/UserModelBatchDeleteResult' },
    'user.myTeamModels.batchUpdate': { $ref: '#/components/schemas/UserModelBatchUpdateResult' },
    'user.keyTags.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.keyTags.reorder': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.modelLibrary.hidden.update': { $ref: '#/components/schemas/ModelLibraryHiddenResult' },
    'user.modelLibrary.hidden.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.modelLibrary.star': { $ref: '#/components/schemas/ModelLibraryStarResult' },
    'user.modelLibrary.order': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.modelLibrary.order2': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.modelLibrary.order.byTest.update': { $ref: '#/components/schemas/ModelLibraryOrderByTestResult' },
    'admin.retentionConfig.list': { $ref: '#/components/schemas/AdminRetentionConfig' },
    'admin.retentionConfig.update': { $ref: '#/components/schemas/AdminRetentionConfigUpdateResponse' },
    'admin.retention.runCompress': { $ref: '#/components/schemas/RetentionTaskQueued' },
    'admin.retention.runPurge': { $ref: '#/components/schemas/RetentionTaskQueued' },
    'admin.retention.tasks.byTaskId.get': { $ref: '#/components/schemas/RetentionTaskStatus' },
    'admin.requestQuotaConfig.update': { $ref: '#/components/schemas/RequestQuotaConfigResponse' },
    'admin.agentWeb.list': { $ref: '#/components/schemas/AgentWebConfigResponse' },
    'agent.manage.threads.list': { type: 'array', items: { $ref: '#/components/schemas/AgentManageThread' } },
    'agent.manage.threads.byId.get': { $ref: '#/components/schemas/AgentManageThreadDetail' },
    'clientEvents.create': { $ref: '#/components/schemas/ClientEventCreateResponse' },
    'clientEvents.capabilities.list': { $ref: '#/components/schemas/ClientEventCapabilitiesResponse' },
    'clientEvents.live.list': { $ref: '#/components/schemas/ClientEventLiveResponse' },
    'clientEvents.recentEvents.list': { $ref: '#/components/schemas/ClientEventRecentResponse' },
    'i18n.catalog.list': { $ref: '#/components/schemas/I18nCatalogResponse' },
    'admin.agentWeb.update': { $ref: '#/components/schemas/AgentWebConfigResponse' },
    'admin.requestQuotaConfig.list': { $ref: '#/components/schemas/RequestQuotaConfig' },
    'admin.providers.lookupIndex.list': { $ref: '#/components/schemas/ProviderLookupIndexResponse' },
    'admin.providers.quickAdd.create': { $ref: '#/components/schemas/QuickAddProviderResponse' },
    'admin.seriesIcons.byName.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.oauthClients.list': { $ref: '#/components/schemas/AdminOAuthClientListResponse' },
    'admin.oauthClients.create': { $ref: '#/components/schemas/AdminOAuthClientCreateResponse' },
    'admin.oauthClients.byClientId.update': { $ref: '#/components/schemas/AdminOAuthClientUpdateResponse' },
    'admin.oauthClients.byClientId.rotateSecret': { $ref: '#/components/schemas/AdminOAuthClientRotateResponse' },
    'admin.oauthClients.byClientId.delete': { $ref: '#/components/schemas/AdminOAuthClientDeleteResponse' },
    'user.models.byId.info.list': { $ref: '#/components/schemas/UserModelInfo' },
    'user.providers.list': { type: 'array', items: { $ref: '#/components/schemas/UserProviderListItem' } },
    'user.products.list': { type: 'array', items: { $ref: '#/components/schemas/UserProduct' } },
    'user.providerTags.list': { type: 'array', items: { $ref: '#/components/schemas/ProviderTag' } },
    'user.providers.quota.list': { $ref: '#/components/schemas/UserProviderQuotaResponse' },
    'user.providers.quota.refresh': { $ref: '#/components/schemas/UserProviderQuotaResponse' },
    '2fa.generate.list': { $ref: '#/components/schemas/TwoFactorGenerateResponse' },
    '2fa.enable': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    '2fa.disable': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    '2fa.verify': { $ref: '#/components/schemas/TwoFactorVerifyResponse' },
    '2fa.status.list': { $ref: '#/components/schemas/TwoFactorStatusResponse' },
    'user.notificationSettings.list': { $ref: '#/components/schemas/NotificationSettingsResponse' },
    'user.notificationSettings.update': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.notificationSettings.test': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.notifications.list': { type: 'array', items: { $ref: '#/components/schemas/NotificationItem' } },
    'user.notifications.byId.read': { type: 'object', properties: { success: { type: 'boolean' } }, required: ['success'], additionalProperties: false },
    'user.notifications.byId.delete': { type: 'object', properties: { success: { type: 'boolean' } }, required: ['success'], additionalProperties: false },
    'user.notifications.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.popupNotices.list': { type: 'array', items: { $ref: '#/components/schemas/PopupNoticeItem' } },
    'user.popupNotices.seen': { type: 'object', properties: { success: { const: true }, marked: { type: 'integer' } }, required: ['success', 'marked'], additionalProperties: false },
    'user.signature.list': { $ref: '#/components/schemas/UserSignatureResponse' },
    'user.signature.update': { $ref: '#/components/schemas/UserSignatureUpdateResponse' },
    'user.settings.update': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.suspension.list': { $ref: '#/components/schemas/UserSuspensionResponse' },
    'admin.policies.list': { $ref: '#/components/schemas/PolicyListResponse' },
    'admin.policies.byId.get': { $ref: '#/components/schemas/PolicyDetailResponse' },
    'admin.policies.create': { $ref: '#/components/schemas/PolicyRecord' },
    'admin.policies.byId.update': { $ref: '#/components/schemas/PolicyRecord' },
    'admin.policies.byId.publish': { $ref: '#/components/schemas/PolicyRecord' },
    'admin.policies.byId.unpublish.create': { $ref: '#/components/schemas/PolicyRecord' },
    'admin.policies.byId.archive.create': { $ref: '#/components/schemas/PolicyRecord' },
    'admin.policies.byId.duplicate.create': { $ref: '#/components/schemas/PolicyRecord' },
    'admin.policies.byId.rollback.byVersion.create': { $ref: '#/components/schemas/PolicyRecord' },
    'admin.policies.fromTemplate.create': { $ref: '#/components/schemas/PolicyRecord' },
    'admin.policies.byId.versions.list': { type: 'array', items: { $ref: '#/components/schemas/PolicyVersion' } },
    'admin.policies.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.policies.bulk.create': { type: 'object', properties: { success: { const: true }, affected: { type: 'integer' } }, required: ['success', 'affected'], additionalProperties: false },
    'admin.policyChannels.list': { type: 'array', items: { $ref: '#/components/schemas/PolicyChannel' } },
    'admin.policyChannels.create': { $ref: '#/components/schemas/PolicyChannel' },
    'admin.policyChannels.byId.update': { $ref: '#/components/schemas/PolicyChannel' },
    'admin.policyChannels.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.policyChannels.byId.test': { $ref: '#/components/schemas/PolicyChannelTestResponse' },
    'admin.policyApprovals.list': { $ref: '#/components/schemas/PolicyApprovalListResponse' },
    'admin.policyApprovals.byId.decide.create': { $ref: '#/components/schemas/PolicyApprovalDecisionResponse' },
    'admin.policyMembers.byUserId.suspend.create': { $ref: '#/components/schemas/PolicyMemberSuspendResponse' },
    'admin.policyMembers.byUserId.resume.create': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.policyMembers.byUserId.bypass.create': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.policyMembers.byUserId.role.create': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.policyMembers.byUserId.offboard.create': { type: 'object', properties: { success: { const: true }, disabled_keys: { type: 'integer' } }, required: ['success', 'disabled_keys'], additionalProperties: false },
    'admin.policyMembers.bulk.create': { $ref: '#/components/schemas/PolicyMemberBulkResponse' },
    'admin.policyTags.list': { type: 'array', items: { $ref: '#/components/schemas/PolicyTagCount' } },
    'admin.popupNotices.list': { $ref: '#/components/schemas/AdminPopupNoticeListResponse' },
    'admin.popupNotices.create': { $ref: '#/components/schemas/AdminPopupNoticeMutationResponse' },
    'admin.popupNotices.byId.update': { $ref: '#/components/schemas/AdminPopupNoticeMutationResponse' },
    'admin.popupNotices.byId.enabled.update': { $ref: '#/components/schemas/AdminPopupNoticeMutationResponse' },
    'admin.popupNotices.byId.reset': { $ref: '#/components/schemas/AdminPopupNoticeResetResponse' },
    'admin.popupNotices.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.injectPrompts.list': { $ref: '#/components/schemas/UserInjectPromptsListResponse' },
    'user.injectPrompts.create': { $ref: '#/components/schemas/UserInjectPromptResponse' },
    'user.injectPrompts.byId.update': { $ref: '#/components/schemas/UserInjectPromptResponse' },
    'user.injectPrompts.byId.toggle': { $ref: '#/components/schemas/UserInjectPromptResponse' },
    'user.injectPrompts.byId.delete': { $ref: '#/components/schemas/UserInjectPromptDeleteResponse' },
    'user.injectPrompts.byId.keys.update': { $ref: '#/components/schemas/UserInjectPromptBindingsResponse' },
    'user.injectPrompts.myKeys.list': { $ref: '#/components/schemas/UserInjectPromptKeysResponse' },
    'authInvites.list': { type: 'array', items: { $ref: '#/components/schemas/AuthInvite' } },
    'authInvites.create': { $ref: '#/components/schemas/AuthInviteCreated' },
    'authInvites.byId.revoke': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.redemptionCodes.list': { type: 'array', items: { $ref: '#/components/schemas/AdminRedemptionCode' } },
    'admin.redemptionCodes.create': { $ref: '#/components/schemas/AdminRedemptionCode' },
    'admin.redemptionCodes.batch': { $ref: '#/components/schemas/AdminRedemptionCodesBatchCreated' },
    'admin.redemptionCodes.generate.create': { $ref: '#/components/schemas/AdminRedemptionCodesGenerated' },
    'admin.redemptionCodes.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.redemptionCodes.batchDelete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.redemptionCodes.batchSetRefundable': { $ref: '#/components/schemas/AdminRedemptionCodeRefundableBatch' },
    'admin.update.check': { $ref: '#/components/schemas/UpdateCheckResponse' },
    'admin.update.status.list': { $ref: '#/components/schemas/UpdateStatus' },
    'admin.update.runtime.list': { $ref: '#/components/schemas/UpdateRuntimeResponse' },
    'admin.update.apply': { $ref: '#/components/schemas/UpdateApplyResponse' },
    'user.alertSettings.list': { $ref: '#/components/schemas/UserAlertSettings' },
    'user.alertSettings.update': { $ref: '#/components/schemas/UserAlertSettingsUpdateResponse' },
    'user.alertSettings.test': { $ref: '#/components/schemas/UserAlertTestResponse' },
    'user.alertHistory.list': { type: 'array', items: { $ref: '#/components/schemas/UserAlertHistoryItem' } },
    'user.hookNotifyRules.list': { $ref: '#/components/schemas/HookNotifyRulesResponse' },
    'user.hookNotifyRules.pushEnabled.update': { $ref: '#/components/schemas/HookNotifyPushUpdateResponse' },
    'user.hookNotifyRules.selection.update': { $ref: '#/components/schemas/HookNotifySelectionUpdateResponse' },
    'user.customInstructions.list': { $ref: '#/components/schemas/UserCustomInstructionsResponse' },
    'user.customInstructions.byFingerprint.get': { $ref: '#/components/schemas/UserCustomInstructionDetail' },
    'admin.settings.update': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.settings.list': { type: 'object', additionalProperties: true, description: 'Dynamic settings dictionary; sensitive values are masked by the server.' },
    'admin.agentWeb.test': { type: 'object', properties: { provider: { type: 'string' }, query: { type: 'string' }, results: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['provider', 'query', 'results'], additionalProperties: true },
    'admin.userGroups.list': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'admin.userGroups.create': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'admin.userGroups.byId.update': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'admin.userGroups.byId.delete': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'admin.userGroups.byId.rules.list': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'admin.userGroups.byId.rules.create': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'admin.userGroups.byId.setDefault.update': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'admin.userGroupRules.byId.update': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'admin.userGroupRules.byId.delete': { $ref: '#/components/schemas/DeprecatedRouteError' },
    'user.pluginPrefOptin.list': { $ref: '#/components/schemas/UserPluginPrefOptin' },
    'user.pluginPrefOptin.update': { $ref: '#/components/schemas/UserPluginPrefOptinUpdate' },
    'agent.images.list': { type: 'array', items: { $ref: '#/components/schemas/AgentImage' } },
    'agent.images.create': { $ref: '#/components/schemas/AgentImageGenerated' },
    'agent.manage.attachments.create': { $ref: '#/components/schemas/AgentAttachmentUploadResponse' },
    'agent.manage.attachments.url.create': { $ref: '#/components/schemas/AgentAttachmentUrlResponse' },
    'agent.manage.attachments.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'agent.manage.attachments.byId.get': { $ref: '#/components/schemas/AgentAttachment' },
    'admin.policyAlertRules.list': { type: 'array', items: { $ref: '#/components/schemas/PolicyAlertRule' } },
    'admin.policyAlertRules.create': { $ref: '#/components/schemas/PolicyAlertRule' },
    'admin.policyAlertRules.byId.update': { $ref: '#/components/schemas/PolicyAlertRule' },
    'admin.policyAlertRules.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.policySettings.list': { $ref: '#/components/schemas/PolicySettingsResponse' },
    'admin.policySettings.update': { type: 'object', properties: { success: { const: true }, settings: { type: 'object', additionalProperties: true } }, required: ['success', 'settings'], additionalProperties: false },
    'admin.policySettings.killSwitch.create': { type: 'object', properties: { success: { const: true }, kill_switch: { type: 'boolean' }, kill_switch_until: { type: ['string', 'null'] } }, required: ['success', 'kill_switch', 'kill_switch_until'], additionalProperties: false },
    'admin.policyClients.list': { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/PolicyClientUsage' } } }, required: ['items'], additionalProperties: false },
    'admin.policyGroups.list': { type: 'array', items: { $ref: '#/components/schemas/PolicyGroup' } },
    'admin.policyGroups.create': { $ref: '#/components/schemas/PolicyGroup' },
    'admin.policyGroups.byId.update': { $ref: '#/components/schemas/PolicyGroup' },
    'admin.policyGroups.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.policyTeams.list': { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, is_personal: { type: 'boolean' } }, required: ['id', 'name', 'is_personal'], additionalProperties: false } },
    'admin.policyUsers.list': { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, username: { type: 'string' }, email: { type: 'string' }, is_admin: { type: 'boolean' }, team_id: { type: ['integer', 'null'] } }, required: ['id', 'username', 'email', 'is_admin', 'team_id'], additionalProperties: false } }, total: { type: 'integer' } }, required: ['items', 'total'], additionalProperties: false },
    'admin.policyMembers.list': { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/PolicyMemberItem' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, required: ['items', 'total', 'page', 'limit'], additionalProperties: false },
    'admin.policyExemptions.list': { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/PolicyExemption' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, required: ['items', 'total', 'page', 'limit'], additionalProperties: false },
    'admin.policyExemptions.create': { $ref: '#/components/schemas/PolicyExemption' },
    'admin.policyExemptions.fromHit.byHitId.create': { $ref: '#/components/schemas/PolicyExemption' },
    'admin.policyExemptions.byId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.policyAppeals.list': { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/PolicyAppeal' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, required: ['items', 'total', 'page', 'limit'], additionalProperties: false },
    'admin.policyAppeals.byId.decide.create': { $ref: '#/components/schemas/PolicyAppeal' },
    'admin.policyHits.list': { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/PolicyHit' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, required: ['items', 'total', 'page', 'limit'], additionalProperties: false },
    'admin.policyHits.byId.get': { $ref: '#/components/schemas/PolicyHit' },
    'admin.policyLoginEvents.list': { type: 'array', items: { $ref: '#/components/schemas/PolicyLoginEvent' } },
    'admin.models.create': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.models.byId.test': { $ref: '#/components/schemas/AdminModelTestResponse' },
    'admin.models.testBatch': { $ref: '#/components/schemas/AdminModelTestBatchResponse' },
    'user.models.byId.test': { $ref: '#/components/schemas/AdminModelTestResponse' },
    'user.models.testBatch': { $ref: '#/components/schemas/AdminModelTestBatchResponse' },
    'conversations.list': { type: 'array', items: { $ref: '#/components/schemas/ConversationListItem' } },
    'conversations.create': { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
    'conversations.byId.get': { $ref: '#/components/schemas/ConversationDetail' },
    'conversations.byId.update': { type: 'object', properties: { ok: { const: true } }, required: ['ok'], additionalProperties: false },
    'conversations.byId.fork.create': { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
    'conversations.byId.messages.create': { type: 'object', properties: { ok: { const: true } }, required: ['ok'], additionalProperties: false },
    'conversations.byId.messages.update': { type: 'object', properties: { ok: { const: true } }, required: ['ok'], additionalProperties: false },
    'conversations.byId.messages.byMsgIndex.delete': { type: 'object', properties: { ok: { const: true } }, required: ['ok'], additionalProperties: false },
    'conversations.byId.delete': { type: 'object', properties: { ok: { const: true } }, required: ['ok'], additionalProperties: false },
    'user.sessions.search': { $ref: '#/components/schemas/UserSessionSearchResponse' },
    'user.sessions.list': { $ref: '#/components/schemas/UserSessionListResponse' },
    'user.sessions.bySessionKey.messages.list': { $ref: '#/components/schemas/UserSessionDetailResponse' },
    'user.sessions.bySessionKey.summary': { $ref: '#/components/schemas/UserSessionSummaryResponse' },
    'user.sessions.bySessionKey.summary2': { $ref: '#/components/schemas/UserSessionSummaryResponse' },
    'user.redeem': { $ref: '#/components/schemas/UserRedeemResponse' },
    'admin.users.byId.refund.create': { $ref: '#/components/schemas/AdminUserRefundResponse' },
    'admin.users.byId.update': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.usageLogs.byId.get': { type: 'object', properties: { log: { allOf: [{ $ref: '#/components/schemas/UserUsageLogDetail' }, { type: 'object', properties: { message_analysis: { type: 'object', additionalProperties: true }, username: { type: ['string', 'null'] }, key_prefix: { type: ['string', 'null'] }, key_name: { type: ['string', 'null'] }, series: { type: ['string', 'null'] }, model_name: { type: ['string', 'null'] }, upstream_model_id: { type: ['string', 'null'] }, requested_model: { type: ['string', 'null'] }, resolved_model: { type: ['string', 'null'] }, response_model: { type: ['string', 'null'] }, provider_name: { type: ['string', 'null'] } }, additionalProperties: true }] } }, required: ['log'], additionalProperties: false },
    'user.traceSessions.list': { type: 'array', items: { $ref: '#/components/schemas/UserTraceSession' } },
    'user.traceSessions.byPublicId.get': { $ref: '#/components/schemas/UserTraceSessionDetailResponse' },
    'user.taskGroups.list': { oneOf: [{ $ref: '#/components/schemas/TaskGroupsResponse' }, { $ref: '#/components/schemas/TaskGroupDetailResponse' }] },
    'user.taskTree.list': { $ref: '#/components/schemas/TaskTreeResponse' },
    'user.usageLogs.export': { type: 'string', format: 'binary', description: 'CSV download; errors are returned as JSON.' },
    'user.traceSessions.byPublicId.export': { oneOf: [{ $ref: '#/components/schemas/UserTraceSessionDetailResponse' }, { type: 'string', format: 'binary', description: 'CSV download when format=csv.' }] },
    'passkey.register.options.list': { type: 'object', additionalProperties: true, description: 'WebAuthn registration options; challenge and credential parameters depend on server configuration.' },
    'passkey.login.options.create': { type: 'object', additionalProperties: true, description: 'WebAuthn authentication options; challenge and allowCredentials depend on the selected account.' },
    'passkey.register.verify': { $ref: '#/components/schemas/PasskeyRegistrationResponse' },
    'passkey.login.verify': { $ref: '#/components/schemas/PasskeyLoginResponse' },
    'passkey.byCredentialID.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'passkey.list.list': { type: 'array', items: { $ref: '#/components/schemas/PasskeyListItem' } },
    'user.modelTrace.bank.list': { $ref: '#/components/schemas/ModelTraceBankResponse' },
    'user.modelTrace.targets.list': { $ref: '#/components/schemas/ModelTraceTargetListResponse' },
    'user.modelTrace.jobs.list': { $ref: '#/components/schemas/ModelTraceJobListResponse' },
    'user.modelTrace.jobs.create': { $ref: '#/components/schemas/ModelTraceJobResponse' },
    'user.modelTrace.jobs.byId.get': { $ref: '#/components/schemas/ModelTraceJobResponse' },
    'user.modelTrace.jobs.byId.cancel': { $ref: '#/components/schemas/ModelTraceJobResponse' },
    'admin.models.byId.delete': { type: 'object', properties: { success: { const: true }, deleted: { const: 1 } }, required: ['success', 'deleted'], additionalProperties: false },
    'admin.models.batchDelete': { type: 'object', properties: { success: { const: true }, deleted: { type: 'integer' } }, required: ['success', 'deleted'], additionalProperties: false },
    'admin.models.batchUpdate': { type: 'object', properties: { success: { const: true }, updated: { type: 'integer' }, cleared_keys: { type: 'integer' } }, required: ['success', 'updated', 'cleared_keys'], additionalProperties: false },
    'admin.models.batchAdd': { type: 'object', properties: { success: { const: true }, added: { type: 'integer' } }, required: ['success', 'added'], additionalProperties: false },
    'admin.models.batchUpdatePrices': { $ref: '#/components/schemas/AdminModelBatchCountResponse' },
    'admin.models.batchSetPrices': { $ref: '#/components/schemas/AdminModelPriceBatchResponse' },
    'admin.models.batchSetReferencePrices': { $ref: '#/components/schemas/AdminModelPriceBatchResponse' },
    'admin.models.batchUpdateRatelimit': { $ref: '#/components/schemas/AdminModelBatchCountResponse' },
    'admin.models.batchUpdateDescription': { $ref: '#/components/schemas/AdminModelBatchCountResponse' },
    'admin.models.batchUpdateSeries': { $ref: '#/components/schemas/AdminModelBatchCountResponse' },
    'admin.models.batchSyncCachedPrice': { $ref: '#/components/schemas/AdminModelBatchCountResponse' },
    'admin.models.batchAdjustByReferencePreview': { type: 'object', properties: { preview: { type: 'array', items: { $ref: '#/components/schemas/AdminModelReferencePricePreviewItem' } } }, required: ['preview'], additionalProperties: false },
    'admin.models.batchAdjustByReference': { $ref: '#/components/schemas/AdminModelBatchCountResponse' },
    'admin.modelLibrary.list': { type: 'object', properties: { view: { enum: ['providers', 'models'] }, team_id: { type: ['integer', 'null'] }, items: { type: 'array', items: { oneOf: [{ $ref: '#/components/schemas/AdminModelLibraryProvider' }, { $ref: '#/components/schemas/AdminModelLibraryModel' }] } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' }, stats: { $ref: '#/components/schemas/AdminModelLibraryStats' }, providers: { type: 'array', items: { $ref: '#/components/schemas/AdminModelLibraryProvider' } }, series: { type: 'array', items: { type: 'string' } } }, required: ['view', 'team_id', 'items', 'total', 'page', 'limit', 'stats', 'providers', 'series'], additionalProperties: false },
    'auth.status.list': { $ref: '#/components/schemas/AuthStatusResponse' },
    'auth.me.list': { $ref: '#/components/schemas/AuthSessionUser' },
    'auth.setPassword.create': { $ref: '#/components/schemas/AuthPasswordMutationResponse' },
    'auth.changePassword.create': { $ref: '#/components/schemas/AuthPasswordMutationResponse' },
    'auth.feishu.status.list': { $ref: '#/components/schemas/FeishuStatusResponse' },
    'auth.feishu.pending.list': { $ref: '#/components/schemas/FeishuPendingResponse' },
    'auth.passport.redirectUri.list': { $ref: '#/components/schemas/PassportRedirectUriResponse' },
    'admin.fusionConfigs.list': { type: 'array', items: { $ref: '#/components/schemas/FusionConfig' } },
    'admin.fusionConfigs.create': { $ref: '#/components/schemas/FusionConfig' },
    'admin.fusionConfigs.byId.get': { $ref: '#/components/schemas/FusionConfig' },
    'admin.fusionConfigs.byId.update': { $ref: '#/components/schemas/FusionConfig' },
    'admin.fusionConfigs.byId.delete': { type: 'object', properties: { success: { const: true }, message: { type: 'string' } }, required: ['success', 'message'], additionalProperties: false },
    'admin.fusionConfigs.batchDelete': { type: 'object', properties: { success: { const: true }, message: { type: 'string' } }, required: ['success', 'message'], additionalProperties: false },
    'admin.fusionUsage.list': { type: 'object', properties: { data: { type: 'array', items: { $ref: '#/components/schemas/FusionUsageRecord' } }, total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' } }, required: ['data', 'total', 'limit', 'offset'], additionalProperties: false },
    'admin.fusionUsage.stats.list': { $ref: '#/components/schemas/FusionUsageStats' },
    'user.modelLibrary.list': { type: 'object', properties: { teams: { type: 'array', items: { $ref: '#/components/schemas/UserLibraryTeam' } }, starred_models: { type: 'array', items: { $ref: '#/components/schemas/UserLibraryModel' } }, available_series: { type: 'array', items: { type: 'string' } }, total_models: { type: 'integer' } }, required: ['teams', 'starred_models'], additionalProperties: false },
    'user.modelLibrary.search': { type: 'object', properties: { models: { type: 'array', items: { $ref: '#/components/schemas/UserLibraryModel' } }, pagination: { $ref: '#/components/schemas/UserLibraryPagination' } }, required: ['models', 'pagination'], additionalProperties: false },
    'admin.providers.create': { type: 'object', properties: { success: { const: true }, id: { type: 'string' } }, required: ['success', 'id'], additionalProperties: false },
    'admin.providers.byId.delete': { type: 'object', properties: { success: { const: true }, deletedModels: { type: 'integer' } }, required: ['success', 'deletedModels'], additionalProperties: false },
    'admin.providers.byId.toggleQuota': { type: 'object', properties: { success: { const: true }, quota_enabled: { type: 'boolean' } }, required: ['success', 'quota_enabled'], additionalProperties: false },
    'admin.providers.byId.toggleEnabled': { type: 'object', properties: { success: { const: true }, enabled: { type: 'boolean' } }, required: ['success', 'enabled'], additionalProperties: false },
    'admin.providers.byId.ping': { $ref: '#/components/schemas/ProviderPingResponse' },
    'admin.providers.byId.syncModels': { $ref: '#/components/schemas/ProviderModelSyncResponse' },
    'admin.providers.byId.defaultQuotaScript.list': { type: 'object', properties: { script: { type: 'string' } }, required: ['script'], additionalProperties: false },
    'admin.providers.byId.quotaScript.create': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.providers.byId.proxyPool.add': { type: 'object', properties: { success: { const: true }, proxy: { $ref: '#/components/schemas/ProviderProxyEntry' } }, required: ['success', 'proxy'], additionalProperties: false },
    'admin.providers.byId.proxyPool.create': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.providers.byId.proxyPool.byProxyId.delete': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'admin.providers.byId.proxyPool.byProxyId.toggle': { type: 'object', properties: { success: { const: true }, enabled: { type: 'boolean' } }, required: ['success', 'enabled'], additionalProperties: false },
    'admin.providers.byId.cleanupStaleModels': { $ref: '#/components/schemas/ProviderCleanupStaleResponse' },
    'admin.providers.byId.fetchModels': { $ref: '#/components/schemas/ProviderFetchModelsResponse' },
    'admin.providers.cleanupStaleModels': { $ref: '#/components/schemas/ProviderCleanupAllResponse' },
    'admin.providers.byId.checkQuota': { $ref: '#/components/schemas/ProviderQuotaCheckResponse' },
    'admin.providers.byId.refreshKey': { type: 'object', properties: { success: { const: true }, expiresAt: { type: ['string', 'null'] } }, required: ['success'], additionalProperties: false },
    'admin.providers.byId.tags.update': { type: 'object', properties: { success: { const: true }, tags: { type: 'array', items: { $ref: '#/components/schemas/ProviderTag' } } }, required: ['success', 'tags'], additionalProperties: false },
    'admin.providers.cpa.accounts.create': { type: 'object', properties: { accounts: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['accounts'], additionalProperties: false },
    'admin.providers.list': { oneOf: [
      { type: 'array', items: { type: 'object', additionalProperties: true, description: 'Provider rows with API key secrets removed; includes has_api_key, api_key_count, endpoints and tags.' } },
      { type: 'object', properties: { items: { type: 'array', items: { type: 'object', additionalProperties: true } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' }, stats: { type: 'object', additionalProperties: true } }, required: ['items', 'total', 'page', 'limit', 'stats'], additionalProperties: false },
    ] },
    'admin.providers.byId.get': { $ref: '#/components/schemas/ProviderAdminDetail' },
    'admin.providers.refreshStatus': { type: 'array', items: { $ref: '#/components/schemas/ProviderRefreshStatus' } },
    'admin.policies.overview.list': { type: 'object', properties: { policies: { type: 'object', additionalProperties: { type: 'integer' } }, members: { type: 'object', additionalProperties: { type: 'integer' } }, hits: { type: 'object', additionalProperties: { type: 'integer' } }, top_policies: { type: 'array', items: { type: 'object', properties: { policy_id: { type: 'integer' }, policy_name: { type: 'string' }, hits: { type: 'integer' } }, required: ['policy_id', 'policy_name', 'hits'], additionalProperties: false } }, top_clients: { type: 'array', items: { type: 'object', properties: { request_source: { type: 'string' }, hits: { type: 'integer' }, label: { type: 'string' } }, required: ['request_source', 'hits', 'label'], additionalProperties: false } }, pending: { type: 'object', properties: { approvals: { type: 'integer' }, appeals: { type: 'integer' } }, required: ['approvals', 'appeals'], additionalProperties: false } }, required: ['policies', 'members', 'hits', 'top_policies', 'top_clients', 'pending'], additionalProperties: false },
    'admin.policies.templates.list': { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, category: { type: 'string' }, scope_type: { type: 'string' }, effect: { type: 'string' }, action: { type: 'string' }, priority: { type: 'integer' }, status_code: { type: 'integer' }, conditions: { type: 'object', additionalProperties: true }, settings: { type: 'object', additionalProperties: true } }, required: ['key', 'name', 'description', 'category', 'scope_type', 'effect', 'action', 'priority', 'conditions'], additionalProperties: false } },
    'admin.policies.effective.list': { type: 'object', properties: { settings: { type: 'object', additionalProperties: true }, policies: { type: 'array', items: { $ref: '#/components/schemas/PolicyRecord' } }, exemptions: { type: 'array', items: { $ref: '#/components/schemas/PolicyExemption' } } }, required: ['settings', 'policies', 'exemptions'], additionalProperties: false },
    'admin.policies.health.list': { type: 'object', properties: { expiring_soon: { type: 'integer' }, zero_hits_30d: { type: 'integer' }, orphan_teams: { type: 'integer' }, orphan_members: { type: 'integer' }, expired_exemptions: { type: 'integer' }, items: { type: 'object', properties: { expiring: { type: 'array', items: { $ref: '#/components/schemas/PolicyHealthItem' } }, zero_hits: { type: 'array', items: { $ref: '#/components/schemas/PolicyHealthItem' } }, orphans: { type: 'array', items: { $ref: '#/components/schemas/PolicyHealthItem' } } }, required: ['expiring', 'zero_hits', 'orphans'], additionalProperties: false } }, required: ['expiring_soon', 'zero_hits_30d', 'orphan_teams', 'orphan_members', 'expired_exemptions', 'items'], additionalProperties: false },
    'admin.policies.conflicts.list': { type: 'array', items: { $ref: '#/components/schemas/PolicyConflict' } },
    'admin.policies.export': { type: 'object', properties: { version: { const: 1 }, exported_at: { type: 'string', format: 'date-time' }, policies: { type: 'array', items: { $ref: '#/components/schemas/PolicyRecord' } } }, required: ['version', 'exported_at', 'policies'], additionalProperties: false },
    'admin.policies.preview.create': { type: 'object', properties: { match: { type: 'boolean' }, reasons: { type: 'array', items: { type: 'string' } }, decision: { $ref: '#/components/schemas/PolicyRecord' } }, required: ['match', 'reasons', 'decision'], additionalProperties: false },
    'admin.policies.byId.diff.list': { type: 'object', properties: { from: { type: ['integer', 'null'] }, to: { type: 'integer' }, diff: { type: 'object', additionalProperties: true } }, required: ['from', 'to', 'diff'], additionalProperties: false },
    'admin.policies.schema.list': { type: 'object', properties: { version: { const: 1 }, description: { type: 'string' }, required: { type: 'array', items: { type: 'string' } }, enums: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } }, condition_keys: { type: 'array', items: { type: 'string' } } }, required: ['version', 'description', 'required', 'enums', 'condition_keys'], additionalProperties: false },
    'admin.policies.simulate.create': { oneOf: [
      { $ref: '#/components/schemas/PolicySimulationResponse' },
      { type: 'object', properties: { total: { type: 'integer' }, matched: { type: 'integer' }, match_rate: { type: 'number' }, examples: { type: 'array', items: { $ref: '#/components/schemas/PolicySimulationExample' } } }, required: ['total', 'matched', 'match_rate', 'examples'], additionalProperties: false },
    ] },
    'admin.policies.outputScan.create': { type: 'object', properties: { scanned: { type: 'integer' }, matched: { type: 'integer' } }, required: ['scanned', 'matched'], additionalProperties: false },
    'admin.policies.report.list': { oneOf: [
      { $ref: '#/components/schemas/PolicyReport' },
      { type: 'string', description: 'CSV report returned when format=csv.' },
    ] },
    'admin.policies.analytics.list': { $ref: '#/components/schemas/PolicyAnalytics' },
    'admin.policies.import': { type: 'object', properties: { dry_run: { type: 'boolean' }, results: { type: 'array', items: { $ref: '#/components/schemas/PolicyImportResult' } } }, required: ['dry_run', 'results'], additionalProperties: false },
    'admin.auditLogs.list': { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/AdminAuditLog' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' } }, required: ['items', 'total', 'page', 'limit'], additionalProperties: false },
    'admin.errorLogs.list': { type: 'object', properties: { logs: { type: 'array', items: { $ref: '#/components/schemas/AdminErrorLog' } }, total: { type: 'integer' }, page: { type: 'integer' }, limit: { type: 'integer' }, retention_days: { type: 'integer' } }, required: ['logs', 'total', 'page', 'limit', 'retention_days'], additionalProperties: false },
    'admin.feishuLogin.list': { $ref: '#/components/schemas/FeishuAdminConfig' },
    'admin.feishuLogin.update': { type: 'object', properties: { success: { const: true }, enabled: { type: 'boolean' }, appId: { type: 'string' }, appSecret: { type: 'string' }, hasAppSecret: { type: 'boolean' }, tenantKey: { type: 'string' }, redirectUri: { type: 'string' }, source: { type: 'string' } }, required: ['success', 'enabled', 'appId', 'appSecret', 'hasAppSecret', 'tenantKey', 'redirectUri', 'source'], additionalProperties: false },
    'user.codeBalances.list': { type: 'array', items: { $ref: '#/components/schemas/UserCodeBalanceItem' } },
    'user.models.uptime.list': { $ref: '#/components/schemas/ModelUptimeResponse' },
    'user.models.byId.uptime.list': { $ref: '#/components/schemas/ModelUptimeDetailResponse' },
    'admin.models.uptime.list': { $ref: '#/components/schemas/ModelUptimeResponse' },
    'admin.models.byId.uptime.list': { $ref: '#/components/schemas/ModelUptimeDetailResponse' },
    'user.apiKeys.byId.usage.list': { type: 'array', items: { $ref: '#/components/schemas/ApiKeyDailyUsageItem' } },
    'user.apiKeys.byId.models.list': { $ref: '#/components/schemas/ApiKeyModelsResponse' },
    'user.apiKeys.byId.harnessModels.list': { $ref: '#/components/schemas/ApiKeyHarnessModelsResponse' },
    'user.apiKeys.byId.requestModelBindings.list': { $ref: '#/components/schemas/ApiKeyRequestModelBindingsResponse' },
    'user.apiKeys.byId.requestModelBindings.update': { $ref: '#/components/schemas/ApiKeyRequestModelBindingsUpdateResponse' },
    'user.apiKeys.byId.models.update': { $ref: '#/components/schemas/ApiKeyModelsUpdateResponse' },
    'user.apiKeys.byId.config.list': { $ref: '#/components/schemas/ApiKeyClaudeConfig' },
    'user.apiKeys.byId.fusionConfig.list': { $ref: '#/components/schemas/ApiKeyFusionConfig' },
    'user.apiKeys.byId.fusionConfig.update': { $ref: '#/components/schemas/ApiKeyActionSuccess' },
    'user.apiKeys.byId.tags.update': { $ref: '#/components/schemas/ApiKeyTagsResponse' },
    'user.apiKeys.byId.enabled.update': { $ref: '#/components/schemas/ApiKeyEnabledUpdateResponse' },
    'user.apiKeys.byId.swallowImages.update': { $ref: '#/components/schemas/ApiKeySwallowImagesUpdateResponse' },
    'user.apiKeys.byId.crewrouterCommands.update': { $ref: '#/components/schemas/ApiKeyCommandsUpdateResponse' },
    'user.keyTags.list': { type: 'array', items: { $ref: '#/components/schemas/UserKeyTag' } },
    'user.keyTags.create': { $ref: '#/components/schemas/UserKeyTag' },
    'user.keyTags.byId.update': { $ref: '#/components/schemas/UserKeyTag' },
    'user.apiKeys.byId.members.list': { $ref: '#/components/schemas/ApiKeyMembersResponse' },
    'user.apiKeys.byId.quotaWarning.list': { $ref: '#/components/schemas/ApiKeyQuotaWarning' },
    'user.apiKeys.byId.quotaWarning.update': { $ref: '#/components/schemas/ApiKeyQuotaWarning' },
    'user.usageLogs.list': { $ref: '#/components/schemas/UserUsageLogsResponse' },
    'user.usageLogs.byId.get': { $ref: '#/components/schemas/UserUsageLogDetailResponse' },
    'user.stats.filters.list': { $ref: '#/components/schemas/UserStatsFiltersResponse' },
  };
  return schemas[operationId] || null;
}

function signatureSchemas() {
  const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
  const template = {
    type: ['string', 'null'], maxLength: 2000,
    description: 'Trimmed before storage and length validation (maximum 2000 UTF-16 code units after trim). Explicit null or an empty/whitespace-only string clears the template. Missing fields never clear existing values.',
  };
  const userEnabled = { type: 'boolean' };
  const keyEnabled = { type: ['boolean', 'null'], description: 'true enables, false disables, null inherits the owning user default (not the Co-Key member default).' };
  const text = { type: 'string', maxLength: 2000 };
  const legacy = schema => ({ ...schema, deprecated: true, description: `${schema.description || ''} Compatibility alias, retained for one release.`.trim() });
  const put = key => {
    const enabled = key ? keyEnabled : userEnabled;
    const aliases = field => [field, `signature_${field}`, `${key ? 'key' : 'api'}_signature_${field}`];
    return {
      type: 'object',
      description: 'Complete replacement, not PATCH: both enabled and template are mandatory. Legacy aliases may supply either required field for one release, including mixed new/legacy names. If multiple aliases are present their normalized values must agree; conflicts return 400. Unrecognized properties are ignored. All fields are validated before any database write.',
      properties: Object.fromEntries(['enabled', 'template'].flatMap(field => aliases(field).map((name, i) => [name, i ? legacy(field === 'enabled' ? enabled : template) : field === 'enabled' ? enabled : template]))),
      anyOf: [
        { required: ['enabled', 'template'] },
        { allOf: ['enabled', 'template'].map(field => ({ anyOf: aliases(field).map(name => ({ required: [name] })) })) },
      ],
      additionalProperties: true,
    };
  };
  const inherited = object({ enabled: userEnabled, template: text });
  const effective = object({
    enabled: { type: 'boolean', description: 'Resolved switch; an empty resolved template still produces no signature.' },
    template: { ...text, description: 'Trimmed Key template, or the owning user template when the Key template is empty. Empty means no signature; the example default is never inserted automatically.' },
    source: { type: 'string', enum: ['user', 'key'], description: 'Source of the enabled switch, independent of template inheritance.' },
  });
  const userProperties = {
    enabled: userEnabled, template: text,
    api_signature_enabled: legacy(userEnabled), api_signature_template: legacy(text),
  };
  const keyProperties = {
    enabled: keyEnabled, template,
    key_signature_enabled: legacy(keyEnabled), key_signature_template: legacy(template),
    user_signature_enabled: legacy(userEnabled), user_signature_template: legacy(text),
    inherited, effective,
  };
  return {
    UserSignaturePut: put(false),
    KeySignaturePut: put(true),
    UserSignature: object({ ...userProperties, defaults: object({ template: text, variables: { type: 'array', items: { type: 'string' } } }) }),
    UserSignatureUpdated: object({ success: { const: true }, ...userProperties }),
    KeySignature: object(keyProperties),
    KeySignatureUpdated: object({ success: { const: true }, ...keyProperties }),
    SignatureValidationError: object({
      error: { type: 'string' },
      code: { type: 'string', enum: ['missing_signature_field', 'invalid_signature_field', 'conflicting_signature_fields', 'invalid_signature_enabled', 'invalid_signature_template'] },
    }),
  };
}

function buildOpenApi(operations) {
  const paths = {};
  for (const op of operations) {
    if (op.sdkStatus === 'excluded' && op.exclusion === 'alias') continue;
    const apiPath = openApiPath(op.path);
    paths[apiPath] ||= {};
    const parameters = [...op.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => ({
      name: match[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    const successStatus = managementSuccessStatus(op.operationId);
    const operation = {
      operationId: op.operationId,
      summary: `${op.method} ${op.path}`,
      tags: [op.permissionGroup || op.feature],
      security: op.authModes.includes('oauth') ? [{ oauthBearer: [] }] : op.authModes.includes('api_key') ? [{ bearerApiKey: [] }] : [],
      parameters,
      responses: {
        [successStatus]: {
          description: 'Successful response',
          content: op.response.kind === 'sse'
            ? { 'text/event-stream': { schema: { type: 'string' } } }
            : op.response.kind === 'text'
              ? { [op.response.mediaType || 'text/plain']: { schema: { type: 'string' } } }
              : op.response.kind === 'binary'
                ? { [op.response.mediaType || 'application/octet-stream']: { schema: { type: 'string', format: 'binary' } } }
              : op.response.kind === 'mixed'
                ? Object.fromEntries((op.response.mediaTypes || ['application/json', 'text/csv']).map((mediaType) => [mediaType, {
                  schema: mediaType === 'application/json'
                    ? (managementResponseSchema(op.operationId) || { type: 'object', additionalProperties: true })
                    : mediaType === 'text/event-stream' ? { type: 'string' }
                    : mediaType === 'text/html' ? { type: 'string' } : { type: 'string', format: 'binary' },
                }]))
              : ['html', 'redirect'].includes(op.response.kind)
                ? { 'text/html': { schema: { type: 'string' } } }
              : { 'application/json': { schema: managementResponseSchema(op.operationId) || { type: 'object', additionalProperties: true } } },
        },
      },
      'x-crewrouter-permission': op.permission,
      'x-crewrouter-auth-modes': op.authModes,
      'x-crewrouter-streaming': op.streaming,
      'x-crewrouter-body-limit': op.limits.body,
    };
    if (op.response.redirectStatus) {
      operation.responses[op.response.redirectStatus] = {
        description: 'Browser redirect',
        headers: { Location: { schema: { type: 'string', format: 'uri-reference' } } },
      };
    }
    if (op.response.kind === 'html') operation.responses[successStatus].description = 'HTML page';
    if (op.response.kind === 'redirect') operation.responses[successStatus].description = 'HTML or redirect response';
    if (op.operationId === 'admin.users.list') {
      operation.description = 'Administrator-only user list. Without the page query, returns a full array for legacy consumers. With page specified, returns a paginated object containing items, total, page, limit and filtered stats.';
    }
    if (op.operationId.startsWith('admin.userGroups.') || op.operationId.startsWith('admin.userGroupRules.')) {
      operation.deprecated = true;
      operation.description = 'Deprecated endpoint. Returns HTTP 410; use the corresponding Team endpoint instead.';
    }
    if (op.operationId === 'admin.products.create' || op.operationId === 'admin.products.byId.update') {
      const schema = op.operationId === 'admin.products.create' ? 'AdminProductCreateRequest' : 'AdminProductUpdateRequest';
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } },
      };
    }
    if (op.operationId === 'admin.retentionConfig.update') {
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/AdminRetentionConfigUpdate' } } },
      };
    }
    if (op.operationId === 'admin.teams.byId.rules.create') {
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/TeamQuotaRuleCreateRequest' } } },
      };
    }
    if (op.operationId === 'user.usageLogs.byId.get') {
      operation.description = 'Returns one usage record owned by the authenticated user. messages and response are opaque upstream payloads, can be large, and may contain user data; avoid logging or redistributing them.';
    }
    if (op.operationId === 'user.apiKeys.byId.config.list') {
      operation.description = 'Owner-only Claude Code configuration. Requires keys.secret and an API Key owned by the caller. The response contains the API Key in ANTHROPIC_AUTH_TOKEN; never log or expose it. Legacy hash-only keys return HTTP 410 and must be regenerated.';
    }
    if (op.operationId === 'user.apiKeys.byId.requestModelBindings.update') {
      operation.description = 'Replaces the Key request-name mappings atomically. Harness-scoped rules take precedence over the general rule with the same name, then fall back to the Harness model binding and the default queue. Invalid names, unauthorized target models, or a target model the Key owner cannot use return 400/403 before any write.';
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiKeyRequestModelBindingsPut' } } },
      };
      operation.responses[400] = {
        description: 'Invalid bindings: not an array, more than 100 entries, empty/oversized/control-character name, reserved fusion name, duplicate name within the same harness scope, unknown harness, or missing target model.',
        content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
      };
      operation.responses[403] = {
        description: 'The API Key owner is not authorized to use one of the configured target models.',
        content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
      };
    }
    if (op.operationId === 'user.apiKeys.byId.fusionConfig.update') {
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiKeyFusionConfigPut' } } },
      };
      operation.responses[400] = {
        description: 'Invalid Fusion configuration, including a missing/non-array panel_models or more than 10 distinct non-empty panel models.',
        content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
      };
      operation.responses[403] = {
        description: 'The API Key owner is not authorized to use one of the configured models.',
        content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
      };
    }
    if (op.aliases.length) operation['x-crewrouter-aliases'] = op.aliases;
    if (op.sdkStatus === 'excluded') operation['x-crewrouter-excluded'] = op.exclusion;
    if (!operation.requestBody && ['POST', 'PUT', 'PATCH'].includes(op.method) && op.request.body === 'json') {
      operation.requestBody = {
        required: false,
        content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
      };
    }
    const signatureKey = op.path === '/api/user/api-keys/:id/signature';
    if ((signatureKey || op.path === '/api/user/signature') && ['GET', 'PUT'].includes(op.method)) {
      const name = signatureKey ? 'Key' : 'User';
      const ref = schema => ({ $ref: `#/components/schemas/${schema}` });
      operation.responses[200].content = {
        'application/json': { schema: ref(`${name}Signature${op.method === 'PUT' ? 'Updated' : ''}`) },
      };
      operation.description = signatureKey
        ? 'Key signature configuration. Co-Key members with management access read and update this Key, while inherited/effective values always use the owning user defaults. An empty resolved template produces no signature.'
        : 'User default signature configuration. The example defaults.template is informational only, never an automatic fallback. Empty templates produce no signature.';
      if (op.method === 'PUT') {
        operation.description += ' Complete PUT requires enabled and template (or their legacy aliases); omitted fields return 400 rather than resetting existing values. Validation precedes the atomic write and cache invalidation follows successful commit.';
        operation.requestBody = {
          required: true,
          content: { 'application/json': { schema: ref(`${name}SignaturePut`) } },
        };
        operation.responses[400] = {
          description: 'Invalid signature settings: missing enabled/template (including accepted aliases), undefined field, conflicting aliases after normalization, non-boolean switch (only Key accepts null), non-string/non-null template, or template longer than 2000 after trim. No fields are written and no cache is invalidated.',
          content: { 'application/json': { schema: ref('SignatureValidationError') } },
        };
      }
    }
    paths[apiPath][op.method.toLowerCase()] = operation;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'CrewRouter API',
      version: '27.0.0-beta.6',
      description: 'OpenAI/Anthropic/Gemini-compatible model gateway plus management API.',
    },
    servers: [{ url: 'https://your-host', description: 'CrewRouter instance' }],
    components: {
      schemas: { ...managementSchemas(), ...signatureSchemas() },
      securitySchemes: {
        bearerApiKey: { type: 'http', scheme: 'bearer', description: 'API Key: Authorization: Bearer sk-...' },
        xApiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' },
        oauthBearer: { type: 'http', scheme: 'bearer', description: 'OAuth access token crh_... (gateway only)' },
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'connect.sid' },
      },
    },
    paths,
  };
}

function tsLiteral(value) {
  return JSON.stringify(value, null, 2);
}

function buildTypeScript(operations) {
  const list = operations.map((op) => ({
    operationId: op.operationId,
    method: op.method,
    path: op.path,
    aliases: op.aliases,
    permission: op.permission,
    permissionGroup: op.permissionGroup,
    adminOnly: op.adminOnly,
    authModes: op.authModes,
    streaming: op.streaming,
    dynamic: op.dynamic,
    responseKind: op.response.kind,
    responseMediaType: op.response.mediaType || (op.response.kind === 'sse' ? 'text/event-stream' : op.response.kind === 'binary' ? 'application/octet-stream' : 'application/json'),
    responseSchemaStatus: op.response.schemaStatus,
    responseSchemaRef: op.response.schemaRef,
    sdkStatus: op.sdkStatus,
    exclusion: op.exclusion,
    bodyLimit: op.limits.body,
  }));
  return `// DO NOT EDIT. Generated by sdk/codegen/generate.mjs from server/routes.\n\n` +
    `export interface CrewRouterOperation {\n` +
    `  readonly operationId: string;\n  readonly method: string;\n  readonly path: string;\n  readonly aliases: readonly string[];\n` +
    `  readonly permission: string | null;\n  readonly permissionGroup: string | null;\n  readonly adminOnly: boolean;\n` +
    `  readonly authModes: readonly string[];\n  readonly streaming: boolean;\n  readonly dynamic: boolean;\n` +
    `  readonly responseKind: 'json' | 'sse' | 'text' | 'binary' | 'html' | 'redirect' | 'mixed';\n  readonly responseMediaType: string;\n` +
    `  readonly responseSchemaStatus: 'typed' | 'untyped';\n  readonly responseSchemaRef: string | null;\n` +
    `  readonly sdkStatus: 'generated' | 'manual' | 'excluded';\n  readonly exclusion: string | null;\n  readonly bodyLimit: string;\n}\n\n` +
    `export const CONTRACT_VERSION = 1;\n\n` +
    `export const OPERATIONS: Record<string, CrewRouterOperation> = ${tsLiteral(Object.fromEntries(list.map((op) => [op.operationId, op])))}\n\n` +
    `export const OPERATION_LIST: readonly CrewRouterOperation[] = Object.values(OPERATIONS);\n\n` +
    `export type OperationId = keyof typeof OPERATIONS;\n`;
}

function operationSummaryList(operations) {
  return operations.map((op) => ({
    operationId: op.operationId,
    method: op.method,
    path: op.path,
    aliases: op.aliases,
    permission: op.permission,
    permissionGroup: op.permissionGroup,
    adminOnly: op.adminOnly,
    authModes: op.authModes,
    streaming: op.streaming,
    dynamic: op.dynamic,
    responseKind: op.response.kind,
    responseMediaType: op.response.mediaType || (op.response.kind === 'sse' ? 'text/event-stream' : op.response.kind === 'binary' ? 'application/octet-stream' : 'application/json'),
    responseSchemaStatus: op.response.schemaStatus,
    responseSchemaRef: op.response.schemaRef,
    sdkStatus: op.sdkStatus,
    exclusion: op.exclusion,
  }));
}

function pyLiteral(value) {
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pyLiteral).join(', ')}]`;
  if (typeof value === 'object') {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${pyLiteral(item)}`).join(', ')}}`;
  }
  return 'None';
}

function buildPython(operations) {
  const entries = operationSummaryList(operations)
    .map((op) => `    ${JSON.stringify(op.operationId)}: ${pyLiteral(op)},`)
    .join('\n');
  return `# DO NOT EDIT. Generated by sdk/codegen/generate.mjs from server/routes.\n\n` +
    `from __future__ import annotations\n\n` +
    `from typing import Any\n\n` +
    `CONTRACT_VERSION = 1\n\n` +
    `OPERATIONS: dict[str, dict[str, Any]] = {\n${entries}\n}\n\n` +
    `OPERATION_LIST: list[dict[str, Any]] = list(OPERATIONS.values())\n`;
}

function goQuote(value) {
  return JSON.stringify(String(value));
}

function buildGo(operations) {
  const summaries = operationSummaryList(operations);
  const entries = summaries.map((op) => {
    const aliases = `[]string{${op.aliases.map(goQuote).join(', ')}}`;
    const authModes = `[]string{${op.authModes.map(goQuote).join(', ')}}`;
    const permission = op.permission === null ? '""' : goQuote(op.permission);
    const permissionGroup = op.permissionGroup === null ? '""' : goQuote(op.permissionGroup);
    const exclusion = op.exclusion === null ? '""' : goQuote(op.exclusion);
    return `\t${goQuote(op.operationId)}: {\n` +
      `\t\tOperationID:     ${goQuote(op.operationId)},\n` +
      `\t\tMethod:          ${goQuote(op.method)},\n` +
      `\t\tPath:            ${goQuote(op.path)},\n` +
      `\t\tAliases:         ${aliases},\n` +
      `\t\tPermission:      ${permission},\n` +
      `\t\tPermissionGroup: ${permissionGroup},\n` +
      `\t\tAdminOnly:       ${op.adminOnly},\n` +
      `\t\tAuthModes:       ${authModes},\n` +
      `\t\tStreaming:       ${op.streaming},\n` +
      `\t\tDynamic:         ${op.dynamic},\n` +
      `\t\tResponseKind:    ${goQuote(op.responseKind)},\n` +
      `\t\tResponseMediaType: ${goQuote(op.responseMediaType)},\n` +
      `\t\tResponseSchemaStatus: ${goQuote(op.responseSchemaStatus)},\n` +
      `\t\tResponseSchemaRef:    ${goQuote(op.responseSchemaRef || '')},\n` +
      `\t\tSDKStatus:       ${goQuote(op.sdkStatus)},\n` +
      `\t\tExclusion:       ${exclusion},\n` +
      `\t\tBodyLimit:       ${goQuote(op.bodyLimit)},\n` +
      `\t},\n`;
  }).join('');
  return `// Code generated by sdk/codegen/generate.mjs. DO NOT EDIT.\n\n` +
    `package crewrouter\n\n` +
    `// ContractVersion is the generated operation-surface version.\n` +
    `const ContractVersion = 1\n\n` +
    `// Operation describes one CrewRouter HTTP operation.\n` +
    `type Operation struct {\n` +
    `\tOperationID     string\n` +
    `\tMethod          string\n` +
    `\tPath            string\n` +
    `\tAliases         []string\n` +
    `\tPermission      string\n` +
    `\tPermissionGroup string\n` +
    `\tAdminOnly       bool\n` +
    `\tAuthModes       []string\n` +
    `\tStreaming       bool\n` +
    `\tDynamic         bool\n` +
    `\tResponseKind    string\n` +
    `\tResponseMediaType string\n` +
    `\tResponseSchemaStatus string\n` +
    `\tResponseSchemaRef string\n` +
    `\tSDKStatus       string\n` +
    `\tExclusion       string\n` +
    `\tBodyLimit       string\n` +
    `}\n\n` +
    `// Operations is the generated operation catalog.\n` +
    `var Operations = map[string]Operation{\n${entries}}\n`;
}

function buildReference(operations) {
  const groups = new Map();
  for (const op of operations) {
    const key = op.permissionGroup || op.feature;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(op);
  }
  const lines = ['# CrewRouter API Reference', '', '> Generated from `sdk/contract/operations.json`. Do not edit by hand.', ''];
  for (const [group, items] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`## ${group}`, '', '| operationId | Method | Path | Permission | Auth | Streaming |', '| --- | --- | --- | --- | --- | --- |');
    for (const op of items.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`))) {
      lines.push(`| \`${op.operationId}\` | ${op.method} | \`${op.path}\` | ${op.permission ? `\`${op.permission}\`` : '—'} | ${op.authModes.join(', ') || 'public'} | ${op.streaming ? 'yes' : 'no'} |`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function main() {
  const check = process.argv.includes('--check');
  const operations = collectOperations();
  const manifest = {
    contractVersion: 1,
    generatedBy: 'sdk/codegen/generate.mjs',
    operations,
  };
  const openapi = buildOpenApi(operations);
  const outputs = [
    [OUT_MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`],
    [OUT_OPENAPI, `${JSON.stringify(openapi, null, 2)}\n`],
    [OUT_OPENAPI_DOCS, `${JSON.stringify(openapi, null, 2)}\n`],
    [OUT_TS, buildTypeScript(operations)],
    [OUT_PY, buildPython(operations)],
    [OUT_GO, buildGo(operations)],
    [OUT_REFERENCE, buildReference(operations)],
  ];

  let stale = false;
  for (const [file, content] of outputs) {
    const relative = path.relative(ROOT, file);
    if (check) {
      const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      if (current !== content) {
        console.error(`[sdk:check] stale: ${relative}`);
        stale = true;
      }
    } else {
      ensureDir(file);
      fs.writeFileSync(file, content);
      console.log(`[sdk:generate] wrote ${relative}`);
    }
  }

  const summary = operations.reduce((acc, op) => {
    acc[op.sdkStatus] = (acc[op.sdkStatus] || 0) + 1;
    return acc;
  }, {});
  console.log(`[sdk:generate] operations=${operations.length} generated=${summary.generated || 0} manual=${summary.manual || 0} excluded=${summary.excluded || 0}`);
  if (check && stale) process.exit(1);
}

main();
