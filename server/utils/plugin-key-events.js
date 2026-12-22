'use strict';

// Key 生命周期钩子统一分发：apikey:updated / apikey:deleted / apikey:revoked / apikey:rotated。
// 写入提交后 best-effort 调用，错误隔离，不影响主流程。

const Logger = require('../logger');

async function emitKeyLifecycle(action, payload = {}) {
  try {
    const hooks = require('../plugins/hooks');
    const hookName = `apikey:${action}`;
    if (hooks && typeof hooks.hasSubscribers === 'function' && hooks.hasSubscribers(hookName)) {
      await hooks.apply(hookName, { ...payload }, {
        keyId: payload.keyId ?? null,
        keyPrefix: payload.keyPrefix || '',
        userId: payload.userId ?? null,
        username: payload.username || null,
        action,
      });
    }
  } catch (error) {
    Logger.warn(`[apikey:${action}] 钩子异常: ${error.message}`);
  }
  if (['created', 'updated', 'revoked', 'deleted', 'rotated'].includes(action)) {
    await emitKeyEvent(`apikey.${action}.v1`, {
      keyId: payload.keyId ?? null,
      keyPrefix: payload.keyPrefix || '',
      userId: payload.userId ?? null,
      field: payload.field || (Array.isArray(payload.fields) ? payload.fields.slice(0, 8).join(',') : null),
      observedAt: new Date().toISOString(),
    });
  }
}

async function emitKeyEvent(eventName, payload = {}, permissionsMeta = {}) {
  try {
    const events = require('../plugins/events');
    const definition = events.EVENT_DEFINITIONS[eventName];
    if (!definition) return null;
    return events.publish(eventName, payload);
  } catch (error) {
    Logger.warn(`[plugins] 事件 ${eventName} 分发失败: ${error.message}`);
    return null;
  }
}

module.exports = { emitKeyLifecycle, emitKeyEvent };
