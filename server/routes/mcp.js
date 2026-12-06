'use strict';

const express = require('express');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { extractApiKey, isOAuthBearer, loadApiKeyIdentity } = require('../utils/api-key-identity');
const { loadOAuthToken, touchOAuthToken } = require('../middleware/oauth-bearer');
const { createMcpSessionStore, createMcpProtocolHandler } = require('../mcp/protocol');
const { listVisibleTools, executeTool } = require('../mcp/tools');
const { listResources, readResource } = require('../mcp/resources');
const { listPrompts, getPrompt } = require('../mcp/prompts');

function resolveOrigin(req) {
  const configured = process.env.OAUTH_ISSUER || process.env.CR_PUBLIC_ORIGIN;
  if (configured) return String(configured).replace(/\/+$/, '');
  const host = req.get('host');
  if (!host) return 'http://127.0.0.1';
  return `${req.protocol}://${host}`.replace(/\/+$/, '');
}

function sendUnauthorized(req, res, errorCode = 'unauthorized', message = '需要认证以访问 CrewRouter MCP') {
  const origin = resolveOrigin(req);
  res.set(
    'WWW-Authenticate',
    `Bearer realm="CrewRouter MCP", resource_metadata="${origin}/.well-known/oauth-protected-resource"`
  );
  return res.status(401).json({
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32001,
      message,
      data: { error: errorCode, resource_metadata: `${origin}/.well-known/oauth-protected-resource` },
    },
  });
}

async function resolveMcpAuth(req) {
  if (req.authActor?.user) {
    const user = req.authActor.user;
    return {
      authType: req.authActor.type,
      userId: user.id,
      username: user.username,
      isAdmin: Boolean(user.isAdmin || user.is_admin),
      scopes: req.authActor.scopes || null,
    };
  }

  const key = extractApiKey(req);
  if (isOAuthBearer(req)) {
    if (key) return { error: 'ambiguous_credentials', message: '请仅提供一种认证凭据' };
    const token = String(req.headers.authorization || '').slice(7).trim();
    const auth = await loadOAuthToken(token, { accountOnly: true });
    if (!auth) return { error: 'invalid_token', message: 'OAuth 访问令牌无效或已过期' };
    touchOAuthToken(auth.row);
    const user = auth.user;
    return {
      authType: 'oauth_app',
      userId: user.id,
      username: user.username,
      isAdmin: auth.scopes.includes('admin:manage') && user.is_admin === true,
      scopes: auth.scopes,
    };
  }

  if (key) {
    const result = await loadApiKeyIdentity(pool, key);
    if (!result.actor) {
      return { error: result.error || 'invalid_api_key', message: 'API Key 无效或已停用' };
    }
    const user = result.actor.user;
    return {
      authType: 'api_key',
      userId: user.id,
      username: user.username,
      isAdmin: Boolean(user.isAdmin || user.is_admin),
      scopes: null,
    };
  }

  if (req.session?.user) {
    const user = req.session.user;
    return {
      authType: 'session',
      userId: user.id,
      username: user.username,
      isAdmin: Boolean(user.isAdmin || user.is_admin),
      scopes: null,
    };
  }

  return null;
}

function createMcpRouter(deps = {}) {
  const router = express.Router();
  const sessionStore = deps.sessionStore || createMcpSessionStore();
  const resolveAuth = deps.resolveAuth || resolveMcpAuth;
  const callHttp = deps.callHttp;

  const protocolHandler = createMcpProtocolHandler({
    serverInfo: {
      name: 'crewrouter-mcp',
      version: deps.version || '1.0.0',
    },
    listTools: async (ctx) => listVisibleTools(ctx.authContext),
    callTool: async (name, args, ctx) => executeTool(name, args, ctx),
    listResources: async (ctx) => listResources(ctx),
    readResource: async (uri, ctx) => readResource(uri, ctx),
    listPrompts: async (ctx) => listPrompts(ctx),
    getPrompt: async (name, args, ctx) => getPrompt(name, args, ctx),
  });

  async function authenticateMiddleware(req, res, next) {
    try {
      const authContext = await resolveAuth(req);
      if (!authContext) {
        return sendUnauthorized(req, res);
      }
      if (authContext.error) {
        return sendUnauthorized(req, res, authContext.error, authContext.message);
      }
      req.mcpAuthContext = authContext;
      return next();
    } catch (error) {
      Logger.error('[MCP鉴权] 解析失败:', error.message);
      return res.status(503).json({ error: 'MCP 鉴权服务暂不可用' });
    }
  }

  router.post('/', authenticateMiddleware, async (req, res) => {
    const payload = req.body;
    if (!payload || (typeof payload !== 'object')) {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Invalid JSON payload' },
      });
    }

    const incomingSessionId = req.get('mcp-session-id');
    const isInitialize = !Array.isArray(payload) && payload.method === 'initialize';

    let session = incomingSessionId ? sessionStore.get(incomingSessionId) : null;
    if (incomingSessionId && !session && !isInitialize) {
      return res.status(404).json({
        jsonrpc: '2.0',
        id: payload?.id ?? null,
        error: { code: -32000, message: 'MCP 会话不存在或已过期，请重新 initialize' },
      });
    }
    if (isInitialize || !session) {
      session = sessionStore.create({
        userId: req.mcpAuthContext.userId,
        authType: req.mcpAuthContext.authType,
      });
    }

    res.set('Mcp-Session-Id', session.id);

    const response = await protocolHandler.handlePayload(payload, {
      req,
      session,
      authContext: req.mcpAuthContext,
      callHttp,
    });

    if (response === null) {
      return res.status(202).end();
    }

    const accept = String(req.get('accept') || '').toLowerCase();
    const wantsSseOnly = accept.includes('text/event-stream') && !accept.includes('application/json');
    if (wantsSseOnly) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      return res.end();
    }

    return res.status(200).json(response);
  });

  router.get('/', authenticateMiddleware, (req, res) => {
    const sessionId = req.get('mcp-session-id');
    if (sessionId && !sessionStore.get(sessionId)) {
      return res.status(404).json({ error: 'MCP 会话不存在或已过期' });
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    if (sessionId) res.setHeader('Mcp-Session-Id', sessionId);
    res.write(': connected\n\n');

    const timer = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 25000);
    timer.unref?.();

    req.on('close', () => {
      clearInterval(timer);
    });
  });

  router.delete('/', authenticateMiddleware, (req, res) => {
    const sessionId = req.get('mcp-session-id');
    if (sessionId) sessionStore.remove(sessionId);
    return res.status(204).end();
  });

  return router;
}

const defaultRouter = createMcpRouter();
defaultRouter.createMcpRouter = createMcpRouter;
module.exports = defaultRouter;
