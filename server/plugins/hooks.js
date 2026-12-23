/**
 * 插件钩子总线
 *
 * 所有插件通过 subscribe() 注册钩子；宿主代码（网关、模型列表等）通过 apply()
 * 触发钩子管线。约定：
 *  - 钩子处理器收到 (payload, meta)，返回非 undefined 的对象即视为修改后的 payload；
 *    也可以直接原地修改 payload 后不返回值。
 *  - 单个插件抛错只记录并计入熔断，不影响其他插件与主流程。
 *  - 无订阅者时 hasSubscribers() 为 false，调用方应完全旁路（零开销）。
 */

// hookName -> [{ pluginId, handler, priority }]
const subscribers = new Map();

// 熔断配置：连续失败 N 次后摘除该插件的全部钩子
const ERROR_THRESHOLD = 5;
// 连续成功次数足以清零错误计数
const consecutiveErrors = new Map(); // pluginId -> count

let errorReporter = null; // (pluginId, hookName, err) => void，由 registry 注入
// 轻量诊断统计：hookName -> { calls, errors, totalMs }
const hookStats = new Map();

// 被自动镜像到只读观察者（gateway:observe）的钩子；观察者只收到字段白名单摘要，绝不接收请求正文/凭证。
const OBSERVED_HOOKS = new Set([
  'gateway:requestReceived',
  'gateway:beforeUpstream',
  'gateway:upstreamResponse',
  'gateway:finalResponse',
]);

function summarizeForObserver(hookName, payload = {}, meta = {}) {
  const eventByHook = {
    'gateway:requestReceived': 'request.received',
    'gateway:beforeUpstream': 'request.before_upstream',
    'gateway:upstreamResponse': 'upstream.response',
    'gateway:finalResponse': 'response.final',
  };
  const safe = {
    event: eventByHook[hookName] || hookName,
    hook: hookName,
    model: meta.model ?? payload.model ?? null,
    requestType: meta.requestType || 'gateway',
    providerId: meta.provider?.id || payload.provider?.id || payload.providerId || null,
  };
  if (Number.isFinite(Number(payload.status ?? payload.statusCode))) safe.status = Number(payload.status ?? payload.statusCode);
  if (payload.body !== undefined) {
    try { safe.bodyBytes = Buffer.byteLength(JSON.stringify(payload.body), 'utf8'); } catch { safe.bodyBytes = null; }
  }
  if (payload.bodyText !== undefined && typeof payload.bodyText === 'string') safe.bodyBytes = Buffer.byteLength(payload.bodyText, 'utf8');
  if (payload.headers && typeof payload.headers === 'object') safe.headerNames = Object.keys(payload.headers).slice(0, 50);
  if (payload.changed !== undefined) safe.changed = payload.changed === true;
  if (payload.shortCircuit === true) safe.shortCircuit = true;
  return safe;
}

/**
 * 只读观察者事件发射：fire-and-forget，失败/超时都不影响请求；调用方只传字段白名单摘要。
 */
function observe(event, meta = {}) {
  if (!hasSubscribers('gateway:observe')) return false;
  if (!event || typeof event !== 'object') return false;
  Promise.resolve()
    .then(() => apply('gateway:observe', { event }, {
      model: event.model ?? null,
      requestType: event.requestType || 'gateway',
      providerId: event.providerId || null,
    }))
    .catch(() => { /* 观察者绝不影响主流程 */ });
  return true;
}

/**
 * 只读观察者发射：由网关钩子自动镜像字段白名单摘要。
 */
function emitObserver(hookName, payload, meta = {}) {
  if (hookName === 'gateway:observe' || !OBSERVED_HOOKS.has(hookName)) return;
  observe(summarizeForObserver(hookName, payload, meta), meta);
}

function recordHookStat(hookName, ms, failed) {
  const stat = hookStats.get(hookName) || { calls: 0, errors: 0, totalMs: 0 };
  stat.calls += 1;
  if (failed) stat.errors += 1;
  stat.totalMs = Math.round((stat.totalMs + ms) * 100) / 100;
  hookStats.set(hookName, stat);
}

function stats() {
  const out = {};
  for (const [name, stat] of hookStats.entries()) out[name] = { ...stat, avgMs: stat.calls ? Math.round((stat.totalMs / stat.calls) * 100) / 100 : 0 };
  return out;
}

function resetStats() { hookStats.clear(); }

function setErrorReporter(fn) {
  errorReporter = fn;
}

/**
 * 是否有插件订阅了某个钩子（热路径快速判空用）
 */
function hasSubscribers(hookName) {
  const list = subscribers.get(hookName);
  return !!(list && list.length > 0);
}

function snapshot(hookName) {
  const list = subscribers.get(hookName);
  return list ? list.map(entry => ({ ...entry })) : [];
}

/**
 * 注册钩子
 * @param {string} pluginId
 * @param {string} hookName
 * @param {Function} handler async (payload, meta) => payload|undefined
 * @param {number} priority 数字越小越先执行（默认 100）
 */
function subscribe(pluginId, hookName, handler, priority = 100) {
  if (typeof handler !== 'function') {
    throw new Error(`[plugins] 钩子 ${hookName} 处理器必须是函数`);
  }
  if (!subscribers.has(hookName)) subscribers.set(hookName, []);
  const list = subscribers.get(hookName);
  // 同插件同名钩子幂等注册
  const idx = list.findIndex(s => s.pluginId === pluginId && s.handler === handler);
  if (idx >= 0) return;
  list.push({ pluginId, handler, priority });
  list.sort((a, b) => a.priority - b.priority);
}

/**
 * 摘除某插件的全部钩子（禁用/卸载/熔断时调用）
 */
function unsubscribePlugin(pluginId) {
  for (const [name, list] of subscribers.entries()) {
    const next = list.filter(s => s.pluginId !== pluginId);
    if (next.length === 0) subscribers.delete(name);
    else subscribers.set(name, next);
  }
  consecutiveErrors.delete(pluginId);
}

/**
 * 执行钩子管线
 * @param {string} hookName
 * @param {object} payload 可修改的数据载荷
 * @param {object} meta 只读上下文（provider/model/requestType 等）
 * @returns {Promise<object>} 最终 payload
 */
async function apply(hookName, payload, meta = {}) {
  const list = subscribers.get(hookName);
  if (!list || list.length === 0) return payload;

  let current = payload;
  for (const sub of list) {
    try {
      let timer;
      const startedAt = Date.now();
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`插件钩子 ${hookName} 执行超时`)), 2000);
        });
        const result = await Promise.race([Promise.resolve().then(() => sub.handler(current, meta)), timeout]);
        if (result !== undefined && result !== null) current = result;
        consecutiveErrors.set(sub.pluginId, 0);
        recordHookStat(hookName, Date.now() - startedAt, false);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      recordHookStat(hookName, 0, true);
      reportError(sub.pluginId, hookName, err);
    }
  }
  emitObserver(hookName, current, meta);
  return current;
}

/**
 * 流式 chunk 改写：无订阅者时同步直返，有订阅者时走异步管线
 */
function maybeRewriteChunk(chunkText, meta = {}) {
  if (!hasSubscribers('gateway:responseChunk')) return chunkText;
  return apply('gateway:responseChunk', { chunkText }, meta).then(out =>
    typeof out?.chunkText === 'string' ? out.chunkText : chunkText
  );
}

// 单个插件返回的响应头/响应体安全上限
const MAX_FINAL_RESPONSE_HEADERS = 50;
const MAX_FINAL_RESPONSE_BODY_BYTES = 10 * 1024 * 1024;

/**
 * gateway:beforeUpstream 便捷封装：执行钩子并做模型/供应商/SSRF/body 安全重查。
 * 返回 { changed, override }；插件安全校验失败时抛出 plugin_* 错误。
 */
async function applyBeforeUpstream(originalPayload, meta = {}, policyOptions = {}) {
  if (!hasSubscribers('gateway:beforeUpstream')) return { changed: false, override: {} };
  const payload = { ...originalPayload, headers: { ...(originalPayload.headers || {}) } };
  const out = await apply('gateway:beforeUpstream', payload, meta);
  if (!out || typeof out !== 'object') return { changed: false, override: {} };
  const { validateBeforeUpstreamRewrite } = require('../utils/before-upstream-policy');
  const checked = await validateBeforeUpstreamRewrite(originalPayload, out, policyOptions);
  return { changed: true, override: checked.override || {} };
}

/**
 * gateway:upstreamResponse 便捷封装：返回插件改写后的响应体（未改写时原样返回）。
 */
async function applyUpstreamResponse(payload, meta = {}) {
  if (!hasSubscribers('gateway:upstreamResponse')) return payload?.body;
  try {
    const out = await apply('gateway:upstreamResponse', payload, meta);
    if (out && out.body !== undefined && out.body !== null) return out.body;
  } catch (err) {
    // apply 已隔离单个插件错误，这里兜底
  }
  return payload?.body;
}

/**
 * gateway:finalResponse 钩子的便捷封装：应用状态码/响应头，并在非流式场景返回可替换的响应体。
 * 无订阅者时直接返回原响应体。
 */
async function applyFinalResponseHeaders(res, meta = {}, body) {
  if (!hasSubscribers('gateway:finalResponse')) return body;
  try {
    const payload = { statusCode: res.statusCode, headers: {} };
    if (body !== undefined) payload.body = body;
    const out = await apply('gateway:finalResponse', payload, meta);
    if (!out || typeof out !== 'object') return body;
    if (Number.isInteger(out.statusCode) && out.statusCode >= 100 && out.statusCode <= 599 && !res.headersSent) {
      res.statusCode = out.statusCode;
    }
    if (out.headers && typeof out.headers === 'object' && !Array.isArray(out.headers)) {
      for (const [k, v] of Object.entries(out.headers).slice(0, MAX_FINAL_RESPONSE_HEADERS)) {
        if (v === null || v === undefined) continue;
        if (!/^[A-Za-z0-9-]{1,128}$/.test(String(k))) continue;
        const text = String(v);
        if (/[\r\n]/.test(text) || text.length > 4096) continue;
        try { res.setHeader(k, text); } catch { /* 非法头名忽略 */ }
      }
    }
    if (body !== undefined && out.body !== undefined && out.body !== null && typeof out.body === 'object') {
      try {
        if (Buffer.byteLength(JSON.stringify(out.body), 'utf8') <= MAX_FINAL_RESPONSE_BODY_BYTES) return out.body;
      } catch { /* 不可序列化则忽略 */ }
    }
    return body;
  } catch (err) {
    // 理论上 apply 已隔离单插件错误，这里兜底总线级异常
    return body;
  }
}

function reportError(pluginId, hookName, err) {
  const prev = consecutiveErrors.get(pluginId) || 0;
  const now = prev + 1;
  consecutiveErrors.set(pluginId, now);
  if (errorReporter) {
    try { errorReporter(pluginId, hookName, err, now); } catch { /* 报告器异常忽略 */ }
  }
}

/**
 * 用量落库前的统计元数据钩子（stats:record 便捷封装）
 * 调用方把拟写入 usage_records.plugin_meta 的 meta 传入；无订阅者时同步直返（零开销）。
 */
async function applyStatsRecord(meta, ctxMeta = {}) {
  if (!hasSubscribers('stats:record')) return meta;
  const out = await apply('stats:record', { meta }, ctxMeta);
  const m = out?.meta;
  return (m && typeof m === 'object' && !Array.isArray(m)) ? m : meta;
}

module.exports = {
  setErrorReporter,
  hasSubscribers,
  snapshot,
  subscribe,
  unsubscribePlugin,
  apply,
  observe,
  emitObserver,
  summarizeForObserver,
  maybeRewriteChunk,
  applyBeforeUpstream,
  applyUpstreamResponse,
  applyFinalResponseHeaders,
  applyStatsRecord,
  stats,
  resetStats,
  ERROR_THRESHOLD,
};
