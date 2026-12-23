'use strict';

const { callSelfHttp, sanitizePayload } = require('./contract-engine');
const pluginProviders = require('./plugin-mcp-providers');

const RESOURCES = [
  {
    uri: 'crewrouter://status',
    name: 'CrewRouter Status',
    description: '当前连接的 CrewRouter 实例信息、版本与默认模型',
    mimeType: 'application/json',
  },
  {
    uri: 'crewrouter://models',
    name: 'Available Models',
    description: '当前用户可用的模型列表',
    mimeType: 'application/json',
  },
  {
    uri: 'crewrouter://keys',
    name: 'API Keys',
    description: '当前用户的 API Key 列表（已脱敏）',
    mimeType: 'application/json',
  },
  {
    uri: 'crewrouter://usage/summary',
    name: 'Usage & Balance Summary',
    description: '近期用量统计与当前账户余额',
    mimeType: 'application/json',
  },
];

async function listResources() {
  return [...RESOURCES, ...pluginProviders.listResources()];
}

async function readResource(uri, { req, authContext, callHttp } = {}) {
  const doCall = callHttp || callSelfHttp;
  const wrapJson = (data) => [{ uri, mimeType: 'application/json', text: JSON.stringify(sanitizePayload(data), null, 2) }];

  if (String(uri || '').startsWith('crewrouter://plugins/')) {
    const data = await pluginProviders.readResource(uri, { req, authContext });
    if (data === null) {
      const err = new Error(`未找到资源: ${uri}`);
      err.rpcCode = -32602;
      throw err;
    }
    if (typeof data === 'string') return [{ uri, mimeType: 'text/plain', text: data }];
    return wrapJson(data);
  }

  switch (uri) {
    case 'crewrouter://status': {
      const [instanceRes, versionRes, currentModelRes] = await Promise.all([
        doCall({ req, method: 'GET', targetPath: '/api/instance' }).catch(() => null),
        doCall({ req, method: 'GET', targetPath: '/api/version' }).catch(() => null),
        doCall({ req, method: 'GET', targetPath: '/api/user/current-model' }).catch(() => null),
      ]);
      return wrapJson({
        auth: { type: authContext.authType, username: authContext.username, isAdmin: Boolean(authContext.isAdmin) },
        instance: instanceRes?.ok ? instanceRes.data : null,
        version: versionRes?.ok ? versionRes.data : null,
        currentModel: currentModelRes?.ok ? currentModelRes.data : null,
      });
    }
    case 'crewrouter://models': {
      const res = await doCall({ req, method: 'GET', targetPath: '/api/user/models' });
      return wrapJson(res.ok ? res.data : { error: res.data });
    }
    case 'crewrouter://keys': {
      const res = await doCall({ req, method: 'GET', targetPath: '/api/user/api-keys' });
      return wrapJson(res.ok ? res.data : { error: res.data });
    }
    case 'crewrouter://usage/summary': {
      const [statsRes, balanceRes] = await Promise.all([
        doCall({ req, method: 'GET', targetPath: '/api/user/stats', query: { days: 7 } }).catch(() => null),
        doCall({ req, method: 'GET', targetPath: '/api/user/balance' }).catch(() => null),
      ]);
      return wrapJson({
        stats: statsRes?.ok ? statsRes.data : null,
        balance: balanceRes?.ok ? balanceRes.data : null,
      });
    }
    default: {
      const err = new Error(`未找到资源: ${uri}`);
      err.rpcCode = -32602;
      throw err;
    }
  }
}

module.exports = {
  RESOURCES,
  listResources,
  readResource,
};
