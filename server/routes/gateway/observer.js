'use strict';

// 网关请求级只读观察：请求结束时向 gateway:observe 发送白名单摘要（状态、耗时、模型、请求类型），
// 不含请求/响应正文、密钥、用户输入。无订阅者零开销，观察者异常不影响响应。

const hooks = require('../../plugins/hooks');

function requestTypeFromReq(req) {
  const path = String(req?.path || req?.originalUrl || '').toLowerCase();
  if (path.includes('/messages')) return 'anthropic';
  if (path.includes('/responses')) return 'responses';
  if (path.includes('/interactions')) return 'interactions';
  if (path.includes('generatecontent') || path.includes('/gemini')) return 'gemini';
  return 'openai';
}

function attachGatewayObserver(req, res) {
  if (!req || !res || req.__gatewayObserverAttached) return;
  if (!hooks.hasSubscribers('gateway:observe')) return;
  req.__gatewayObserverAttached = true;
  const startedAt = Date.now();
  res.on('finish', () => {
    try {
      hooks.observe({
        event: 'request.completed',
        status: res.statusCode,
        ok: res.statusCode < 400,
        method: req.method || 'POST',
        path: String(req.path || '').slice(0, 200),
        model: req._requestedModel || req.body?.model || null,
        requestType: requestTypeFromReq(req),
        userId: req.apiUser?.userId ?? null,
        teamId: req.apiUser?.teamId ?? null,
        keyId: req.apiUser?.keyId ?? null,
        latencyMs: Date.now() - startedAt,
      }, {
        model: req._requestedModel || req.body?.model || null,
        requestType: requestTypeFromReq(req),
      });
    } catch (_) { /* 观察者绝不影响主流程 */ }
  });
}

module.exports = { attachGatewayObserver, requestTypeFromReq };
