'use strict';

// 网关类型适配器注册表：magpie 已实现，crewrouter 预留。
const magpie = require('./magpie');

const ADAPTERS = new Map([
  ['magpie', magpie],
]);

const GATEWAY_TYPES = Object.freeze([
  { type: 'magpie', name: 'Magpie', available: true },
  { type: 'crewrouter', name: 'CrewRouter', available: false, note: '即将支持' },
]);

function normalizeGatewayType(type) {
  const value = String(type || 'magpie').trim().toLowerCase();
  return value || 'magpie';
}

function getGatewayAdapter(type) {
  const adapter = ADAPTERS.get(normalizeGatewayType(type));
  if (!adapter) {
    if (normalizeGatewayType(type) === 'crewrouter') throw new Error('CrewRouter 类型网关即将支持');
    throw new Error(`不支持的网关类型: ${type || '-'}`);
  }
  return adapter;
}

function listGatewayTypes() {
  return GATEWAY_TYPES.map(item => ({ ...item }));
}

module.exports = { getGatewayAdapter, listGatewayTypes, normalizeGatewayType, normalizeRootUrl: magpie.normalizeRootUrl };
