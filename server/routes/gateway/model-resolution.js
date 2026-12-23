'use strict';

// 请求级模型解析管线：Key 队列解析（含请求名映射/Harness）→ model:queue 插件 → 路由组展开 → model:resolve 插件。
// 插件只能重排或裁剪已经授权的队列，不能新增模型；异常/无效结果 fail-open 使用原队列。

const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const { resolveModelQueueForRequest } = require('./model-queue');
const { resolveRoutingGroupsForRequest } = require('./routing-group-queue');

function normalizeQueueResult(out, original) {
  let requested;
  if (Array.isArray(out)) requested = out;
  else if (out && Array.isArray(out.queue)) requested = out.queue;
  else if (out && Array.isArray(out.order)) requested = out.order;
  else return null;
  const allowed = new Map(original.map(id => [String(id), id]));
  const seen = new Set();
  const queue = [];
  for (const entry of requested) {
    const id = entry && typeof entry === 'object' ? (entry.id ?? entry.model ?? '') : entry;
    const key = String(id ?? '').trim();
    if (!key || seen.has(key) || !allowed.has(key)) continue;
    seen.add(key);
    queue.push(allowed.get(key));
  }
  return queue.length ? queue : null;
}

async function applyModelQueueHook(hookName, resolved, req, meta = {}) {
  const queue = Array.isArray(resolved?.queue) ? resolved.queue : [];
  if (!queue.length || !pluginHooks.hasSubscribers(hookName)) return resolved;
  try {
    const out = await pluginHooks.apply(hookName, {
      queue: queue.slice(),
      requestedModel: meta.requestedModel || resolved.requestedModelName || req?._requestedModel || req?.body?.model || null,
      requestSource: resolved.requestSource || 'unknown',
      harnessOverride: resolved.harnessOverride === true,
      requestModelOverride: resolved.requestModelOverride === true,
    }, {
      userId: req?.apiUser?.userId ?? null,
      teamId: req?.apiUser?.teamId ?? null,
      keyId: req?.apiUser?.keyId ?? null,
      requestType: meta.requestType || 'gateway',
      model: req?._requestedModel || req?.body?.model || null,
    });
    const nextQueue = normalizeQueueResult(out, queue);
    return nextQueue ? { ...resolved, queue: nextQueue } : resolved;
  } catch (error) {
    Logger.warn(`[${hookName}] 钩子异常，回退原队列: ${error.message}`);
    return resolved;
  }
}

async function resolveRequestModelQueue(req, apiUser, metadata = {}) {
  const requestMeta = { requestType: metadata.requestType || 'gateway' };
  let resolved = resolveModelQueueForRequest(apiUser, req, metadata);
  resolved = await applyModelQueueHook('model:queue', resolved, req, requestMeta);
  resolved = await resolveRoutingGroupsForRequest(req, resolved);
  resolved = await applyModelQueueHook('model:resolve', resolved, req, requestMeta);
  return resolved;
}

module.exports = {
  resolveRequestModelQueue,
  applyModelQueueHook,
  normalizeQueueResult,
};
