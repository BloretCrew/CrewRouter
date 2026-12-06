'use strict';

const crypto = require('node:crypto');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
};

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

function createMcpSessionStore({ ttlMs = 2 * 60 * 60 * 1000, maxSessions = 500 } = {}) {
  const sessions = new Map();

  function cleanup() {
    const now = Date.now();
    for (const [id, session] of sessions.entries()) {
      if (now - session.lastAccessAt > ttlMs) {
        sessions.delete(id);
      }
    }
    if (sessions.size > maxSessions) {
      const sorted = [...sessions.entries()].sort((a, b) => a[1].lastAccessAt - b[1].lastAccessAt);
      const toRemove = sessions.size - maxSessions;
      for (let i = 0; i < toRemove; i++) {
        sessions.delete(sorted[i][0]);
      }
    }
  }

  function create(meta = {}) {
    cleanup();
    const id = crypto.randomUUID();
    const session = {
      id,
      createdAt: Date.now(),
      lastAccessAt: Date.now(),
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      initialized: false,
      clientInfo: null,
      ...meta,
    };
    sessions.set(id, session);
    return session;
  }

  function get(id) {
    if (!id) return null;
    const session = sessions.get(id);
    if (!session) return null;
    if (Date.now() - session.lastAccessAt > ttlMs) {
      sessions.delete(id);
      return null;
    }
    session.lastAccessAt = Date.now();
    return session;
  }

  function remove(id) {
    if (!id) return false;
    return sessions.delete(id);
  }

  return { create, get, remove, cleanup };
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

/**
 * Create a protocol-level MCP handler independent of Express transport details.
 */
function createMcpProtocolHandler({
  serverInfo = { name: 'crewrouter-mcp', version: '1.0.0' },
  listTools,
  callTool,
  listResources,
  readResource,
  listPrompts,
  getPrompt,
}) {
  async function handleSingleMessage(msg, context) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      return jsonRpcError(msg?.id ?? null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request');
    }

    const isNotification = msg.id === undefined || msg.id === null;
    const method = msg.method;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (typeof method !== 'string' || !method) {
      return isNotification ? null : jsonRpcError(msg.id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Missing method');
    }

    try {
      switch (method) {
        case 'initialize': {
          const protocolVersion = negotiateProtocolVersion(params.protocolVersion);
          if (context.session) {
            context.session.protocolVersion = protocolVersion;
            context.session.clientInfo = params.clientInfo || null;
          }
          return jsonRpcResult(msg.id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo,
            instructions: [
              'CrewRouter MCP 已连接。',
              '高频操作（如切换模型、管理 Key、查看用量与会话、跨模型对话）请优先使用 cr_* 语义化工具；',
              '若需调用其他 CrewRouter 接口，请先用 cr_list_operations 搜索 operationId，再用 cr_invoke_operation 执行。',
            ].join('\n'),
          });
        }

        case 'notifications/initialized': {
          if (context.session) context.session.initialized = true;
          return null;
        }

        case 'notifications/cancelled': {
          return null;
        }

        case 'ping': {
          return isNotification ? null : jsonRpcResult(msg.id, {});
        }

        case 'tools/list': {
          const tools = await listTools(context, params);
          return jsonRpcResult(msg.id, { tools });
        }

        case 'tools/call': {
          const name = params.name;
          if (typeof name !== 'string' || !name) {
            return jsonRpcError(msg.id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Missing tool name');
          }
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          const result = await callTool(name, args, context);
          return jsonRpcResult(msg.id, result);
        }

        case 'resources/list': {
          const resources = listResources ? await listResources(context, params) : [];
          return jsonRpcResult(msg.id, { resources });
        }

        case 'resources/read': {
          const uri = params.uri;
          if (typeof uri !== 'string' || !uri) {
            return jsonRpcError(msg.id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Missing resource uri');
          }
          if (!readResource) {
            return jsonRpcError(msg.id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, 'Resources not supported');
          }
          const contents = await readResource(uri, context);
          return jsonRpcResult(msg.id, { contents });
        }

        case 'prompts/list': {
          const prompts = listPrompts ? await listPrompts(context, params) : [];
          return jsonRpcResult(msg.id, { prompts });
        }

        case 'prompts/get': {
          const name = params.name;
          if (typeof name !== 'string' || !name) {
            return jsonRpcError(msg.id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Missing prompt name');
          }
          if (!getPrompt) {
            return jsonRpcError(msg.id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, 'Prompts not supported');
          }
          const promptResult = await getPrompt(name, params.arguments || {}, context);
          return jsonRpcResult(msg.id, promptResult);
        }

        default:
          return isNotification
            ? null
            : jsonRpcError(msg.id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (error) {
      if (isNotification) return null;
      const code = typeof error.rpcCode === 'number' ? error.rpcCode : JSON_RPC_ERRORS.INTERNAL_ERROR;
      return jsonRpcError(msg.id, code, error.message || 'Internal error', error.data);
    }
  }

  async function handlePayload(payload, context) {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Empty batch request');
      }
      const responses = [];
      for (const item of payload) {
        const res = await handleSingleMessage(item, context);
        if (res !== null) responses.push(res);
      }
      return responses.length > 0 ? responses : null;
    }
    return handleSingleMessage(payload, context);
  }

  return { handlePayload, handleSingleMessage };
}

module.exports = {
  SUPPORTED_PROTOCOL_VERSIONS,
  DEFAULT_PROTOCOL_VERSION,
  JSON_RPC_ERRORS,
  jsonRpcResult,
  jsonRpcError,
  createMcpSessionStore,
  createMcpProtocolHandler,
};
