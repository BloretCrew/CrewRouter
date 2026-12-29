'use strict';

// 快捷指令执行器：按顺序执行动作链，维护变量/上一步输出/魔法变量，记录运行与步骤日志。
// 同一套执行器用于手动运行、定时触发、Webhook、网关/虚拟模型触发与 AI 草稿预览。

const { pool } = require('../models/database');
const Logger = require('../logger');
const { validateUrl } = require('./url-validator');
const { pinnedFetchValidated } = require('../proxy-pool');
const { normalizeRule } = require('./shortcut-route-rules');
const { expandRoute } = require('./shortcut-route-engine');
const { classifyIntent } = require('./shortcut-route-classifier');
const { callInternalLLM } = require('./internal-llm');
const pluginToolRegistry = require('./plugin-tool-registry');
const {
  createNotification,
  sendBark,
  dispatchPluginChannels,
} = require('./notifications');
const {
  MAX_STEPS,
  MAX_DURATION_MS,
  MAX_DELAY_MS,
  MAX_OUTPUT_BYTES,
  MAX_ARTIFACT_BYTES,
  asString,
} = require('./shortcut-validation');

const STEP_TYPES = new Set(['route', 'generate', 'if', 'set_variable', 'format_text', 'delay', 'http', 'notify', 'plugin_tool', 'modify_request']);

function safeClone(value, maxBytes = MAX_OUTPUT_BYTES) {
  if (value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    if (text.length === 0) return null;
    if (Buffer.byteLength(text) > maxBytes) {
      return { truncated: true, preview: text.slice(0, 2000) };
    }
    return JSON.parse(text);
  } catch (_) {
    return { value: String(value).slice(0, 4000) };
  }
}

function getPath(obj, path) {
  if (!path) return obj;
  const parts = String(path).split('.').map(p => p.replace(/\[(\d+)\]/g, '.$1')).join('.').split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null) return undefined;
    if (typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function resolvePath(ctx, rawPath) {
  const path = String(rawPath || '').trim();
  if (!path) return '';
  if (path === 'input') return ctx.input;
  if (path === 'trigger') return ctx.trigger;
  if (path === 'last' || path === 'prev' || path === 'previous') return ctx.lastOutput;
  if (path === 'request') return ctx.request || null;
  if (path.startsWith('input.') || path.startsWith('input[')) return getPath(ctx.input, path.slice(6));
  if (path.startsWith('trigger.')) return getPath(ctx.trigger, path.slice(8));
  if (path.startsWith('last.')) return getPath(ctx.lastOutput, path.slice(5));
  if (path.startsWith('prev.')) return getPath(ctx.lastOutput, path.slice(5));
  if (path.startsWith('steps.')) {
    const rest = path.slice(6);
    const dot = rest.indexOf('.');
    if (dot < 0) return ctx.stepOutputs.get(rest);
    const id = rest.slice(0, dot);
    return getPath(ctx.stepOutputs.get(id), rest.slice(dot + 1));
  }
  if (path.startsWith('vars.')) return getPath(ctx.variables, path.slice(5));
  if (path.startsWith('variables.')) return getPath(ctx.variables, path.slice(10));
  if (ctx.variables && Object.prototype.hasOwnProperty.call(ctx.variables, path)) return ctx.variables[path];
  return '';
}

function valueToText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch (_) { return String(value); }
}

function interpolateString(ctx, template) {
  const text = String(template == null ? '' : template);
  const exact = /^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$/.exec(text);
  if (exact) {
    const value = resolvePath(ctx, exact[1]);
    return value === undefined ? '' : value;
  }
  return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, path) => valueToText(resolvePath(ctx, path)));
}

function interpolate(ctx, value) {
  if (typeof value === 'string') return interpolateString(ctx, value);
  if (Array.isArray(value)) return value.map(item => interpolate(ctx, item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolate(ctx, v);
    return out;
  }
  return value;
}

function compareCondition(ctx, condition) {
  if (!condition || typeof condition !== 'object') return false;
  const leftRaw = interpolate(ctx, condition.value);
  const right = interpolate(ctx, condition.compare);
  const op = String(condition.op || 'equals');
  const leftText = valueToText(leftRaw).trim();
  const rightText = valueToText(right).trim();
  if (op === 'exists') return leftRaw !== undefined && leftRaw !== null && leftText !== '';
  if (op === 'empty') return leftText === '';
  if (op === 'equals') return typeof leftRaw === 'object' ? JSON.stringify(leftRaw) === JSON.stringify(right) : leftText === rightText;
  if (op === 'not_equals') return typeof leftRaw === 'object' ? JSON.stringify(leftRaw) !== JSON.stringify(right) : leftText !== rightText;
  if (op === 'contains') return leftText.toLowerCase().includes(rightText.toLowerCase());
  if (op === 'not_contains') return !leftText.toLowerCase().includes(rightText.toLowerCase());
  const ln = Number(leftRaw);
  const rn = Number(right);
  if (!Number.isFinite(ln) || !Number.isFinite(rn)) return false;
  if (op === 'gt') return ln > rn;
  if (op === 'gte') return ln >= rn;
  if (op === 'lt') return ln < rn;
  if (op === 'lte') return ln <= rn;
  return false;
}

function routeConfigFromAction(action, shortcut, ctx) {
  const cfg = action.config || {};
  return {
    id: shortcut.id,
    stateKey: `${shortcut.id}:${action.id}`,
    enabled: true,
    routing: cfg.routing || 'order',
    members: cfg.members || [],
    rules: cfg.rules || [],
    classifier: cfg.classifier || '',
    template: cfg.template || '',
    stays: cfg.stays === 'session' ? 'session' : 'off',
  };
}

function requestBodyForRoute(input, request) {
  if (request && typeof request.body === 'object' && request.body) return request.body;
  if (input && typeof input === 'object' && input.body && typeof input.body === 'object') return input.body;
  if (typeof input === 'string') return { messages: [{ role: 'user', content: input }] };
  if (input && typeof input === 'object' && typeof input.text === 'string') {
    return { messages: [{ role: 'user', content: input.text }] };
  }
  return { messages: [] };
}

async function safeHttpFetch(ctx, action, env, dryRun) {
  const cfg = action.config || {};
  const url = String(interpolate(ctx, cfg.url) || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('HTTP 地址必须以 http:// 或 https:// 开头');
  if (dryRun) return { status: 0, ok: false, preview: true, text: '[preview]', json: null, headers: {} };
  const check = await validateUrl(url, { allowPrivate: false });
  if (!check.ok) throw new Error(check.error || 'HTTP 地址未通过安全校验');
  const headersIn = interpolate(ctx, cfg.headers || {});
  const headers = { 'User-Agent': 'CrewRouter-Shortcut/1.0', ...(headersIn && typeof headersIn === 'object' ? headersIn : {}) };
  const method = String(cfg.method || 'GET').toUpperCase();
  let body;
  if (method !== 'GET' && cfg.body !== undefined && cfg.body !== '') {
    const rawBody = interpolate(ctx, cfg.body);
    if (typeof rawBody === 'string') body = rawBody;
    else body = JSON.stringify(rawBody);
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = typeof rawBody === 'string' ? 'text/plain;charset=utf-8' : 'application/json';
    }
  }
  const timeout = Math.min(20000, Math.max(1000, Number(cfg.timeout_ms) || 15000));
  const response = await pinnedFetchValidated(check, {
    method,
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeout),
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('HTTP 动作不跟随重定向');
  }
  const reader = response.body?.getReader?.();
  const chunks = [];
  let total = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 256 * 1024) {
        await reader.cancel().catch(() => {});
        throw new Error('HTTP 响应超过 256 KiB');
      }
      chunks.push(Buffer.from(value));
    }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const contentType = String(response.headers?.get?.('content-type') || '');
  let json = null;
  if (contentType.includes('json') || /^\s*[[{]/.test(text)) {
    try { json = JSON.parse(text); } catch (_) { json = null; }
  }
  return {
    status: response.status,
    ok: response.ok === true,
    headers: Object.fromEntries((response.headers?.entries?.() || [])),
    text: text.slice(0, 128 * 1024),
    json,
    body: json != null ? json : text.slice(0, 128 * 1024),
  };
}

async function runActionList(ctx, actions, env) {
  let last = ctx.lastOutput;
  for (const action of actions) {
    if (!action || !STEP_TYPES.has(action.type)) continue;
    if (ctx.stepCount >= MAX_STEPS) throw new Error(`执行步骤超过上限 ${MAX_STEPS}`);
    if (Date.now() > ctx.deadline) throw new Error('快捷指令执行超时');
    ctx.stepCount += 1;
    const startedAt = Date.now();
    const stepInput = safeClone(ctx.lastOutput, 64 * 1024);
    let output = null;
    let error = null;
    try {
      output = await runAction(ctx, action, env);
      if (output !== undefined) {
        ctx.lastOutput = output;
        ctx.stepOutputs.set(action.id, output);
        last = output;
      }
    } catch (err) {
      error = err.message || String(err);
      if (!env.dryRun) await recordStep(ctx, action, startedAt, Date.now(), stepInput, null, error, 'failed');
      throw Object.assign(new Error(`${action.type} 动作失败: ${error}`), { cause: err, actionId: action.id });
    }
    if (!env.dryRun) await recordStep(ctx, action, startedAt, Date.now(), stepInput, output, null, 'success');
  }
  return last;
}

async function recordStep(ctx, action, startedAt, finishedAt, input, output, error, status) {
  if (!ctx.runId) return;
  try {
    await ctx.db.query(
      `INSERT INTO shortcut_run_steps (run_id, step_index, action_id, action_type, status, input, output, error, started_at, finished_at, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, to_timestamp($9 / 1000.0), to_timestamp($10 / 1000.0), $11)`,
      [
        ctx.runId, ctx.stepCount, action.id || '', action.type || '', status,
        JSON.stringify(safeClone(input, 64 * 1024)), JSON.stringify(safeClone(output, 128 * 1024)),
        error ? String(error).slice(0, 1000) : null,
        startedAt, finishedAt, Math.max(0, finishedAt - startedAt),
      ]
    );
  } catch (e) {
    Logger.warn(`[Shortcut] 记录步骤失败: ${e.message}`);
  }
}

async function runAction(ctx, action, env) {
  const cfg = action.config || {};
  switch (action.type) {
    case 'route': {
      const shortcut = env.shortcut;
      const route = routeConfigFromAction(action, shortcut, ctx);
      const requestBody = requestBodyForRoute(ctx.input, env.request);
      const classify = (group, intents, userText) => classifyIntent(
        { id: group.id, classifier: group.classifier },
        intents,
        userText,
        {
          db: ctx.db,
          apiKeyId: env.apiKeyId || 0,
          userId: ctx.userId,
          requestBody,
          groupMeta: { groupId: shortcut.id, actionId: action.id },
        }
      );
      const expanded = await expandRoute({
        db: ctx.db,
        group: route,
        userId: ctx.userId,
        requestBody,
        agent: env.agent || '',
        apiKeyId: env.apiKeyId || 0,
        sessionKey: env.sessionKey || '',
        classify,
        dryRun: env.dryRun === true,
      });
      if (expanded.meta?.issue) {
        throw new Error(`路由动作无法展开: ${expanded.meta.issue}`);
      }
      ctx.directives.queue = expanded.members;
      ctx.directives.routeMeta = {
        shortcut_id: shortcut.id,
        action_id: action.id,
        strategy: expanded.meta.strategy || cfg.routing || 'order',
        rule: expanded.meta.rule || 0,
        useEffort: expanded.meta.useEffort || '',
        intent: expanded.meta.intent || '',
        classifierUsed: expanded.meta.classifierUsed || '',
      };
      return { members: expanded.members, queue: expanded.members, meta: expanded.meta };
    }
    case 'generate': {
      const prompt = interpolate(ctx, cfg.prompt);
      const system = interpolate(ctx, cfg.system || '');
      if (env.dryRun) {
        return { text: '[preview] 模型生成结果', model: cfg.model_id, dryRun: true, prompt: valueToText(prompt) };
      }
      const result = await callInternalLLM({
        db: ctx.db,
        userId: ctx.userId,
        apiKeyId: env.apiKeyId || null,
        modelId: cfg.model_id,
        prompt: valueToText(prompt),
        system: valueToText(system),
        maxTokens: cfg.max_tokens,
        temperature: cfg.temperature ?? null,
        purpose: 'shortcut',
        timeoutMs: Math.min(60000, Math.max(5000, ctx.deadline - Date.now())),
        signal: env.signal || null,
      });
      return { text: result.content, model: result.model, usage: result.usage };
    }
    case 'if': {
      const matched = compareCondition(ctx, cfg.condition);
      const branch = matched ? cfg.then : cfg.else;
      const branchOutput = await runActionList(ctx, branch || [], env);
      return { matched, branch: matched ? 'then' : 'else', output: branchOutput };
    }
    case 'set_variable': {
      const value = interpolate(ctx, cfg.value);
      ctx.variables[cfg.name] = value;
      return { name: cfg.name, value };
    }
    case 'format_text': {
      const text = valueToText(interpolate(ctx, cfg.template));
      return { text };
    }
    case 'delay': {
      const ms = Math.max(0, Math.min(MAX_DELAY_MS, Number(cfg.ms) || 0));
      if (!env.dryRun && ms > 0) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, ms);
          timer.unref?.();
          if (env.signal) {
            const abort = () => { clearTimeout(timer); reject(new Error('已取消')); };
            if (env.signal.aborted) abort();
            else env.signal.addEventListener('abort', abort, { once: true });
          }
        });
      }
      return { waited_ms: env.dryRun ? 0 : ms };
    }
    case 'http': {
      return await safeHttpFetch(ctx, action, env, env.dryRun);
    }
    case 'notify': {
      const title = valueToText(interpolate(ctx, cfg.title));
      const body = valueToText(interpolate(ctx, cfg.body));
      const channel = cfg.channel || 'all';
      if (env.dryRun) return { sent: true, dryRun: true, title, body, channel };
      const safeTitle = asString(title || '快捷指令通知', 200);
      const safeBody = asString(body, 4000);
      if (channel === 'inapp' || channel === 'all') {
        await createNotification(ctx.userId, 'shortcut', safeTitle, safeBody, { shortcut_id: env.shortcut?.id || '', run_id: ctx.runId || null });
      }
      if (channel === 'bark' || channel === 'all') {
        await sendBark(ctx.userId, safeTitle, safeBody).catch(() => {});
      }
      try {
        dispatchPluginChannels({ userId: ctx.userId, type: 'shortcut', title: safeTitle, body: safeBody, metadata: { shortcut_id: env.shortcut?.id || '' } });
      } catch (_) {}
      return { sent: true, title: safeTitle, body: safeBody, channel };
    }
    case 'plugin_tool': {
      const name = String(cfg.name || '').trim();
      const entry = pluginToolRegistry.get(name);
      if (!entry) throw new Error(`插件工具不存在: ${name}`);
      if (entry.adminOnly && env.isAdmin !== true) throw new Error('只有管理员可以调用该插件工具');
      const args = interpolate(ctx, cfg.args || {});
      if (env.dryRun) return { result: { preview: true }, tool: name, args };
      const result = await pluginToolRegistry.execute(name, args && typeof args === 'object' ? args : {}, {
        userId: ctx.userId,
        isAdmin: env.isAdmin === true,
        approved: true,
        threadId: null,
        round: null,
      });
      if (result && result.error) throw new Error(String(result.error));
      return { tool: name, result };
    }
    case 'modify_request': {
      const patch = {};
      if (cfg.model !== undefined) patch.model = valueToText(interpolate(ctx, cfg.model)).trim();
      if (cfg.system !== undefined) patch.system = valueToText(interpolate(ctx, cfg.system));
      if (cfg.system_append !== undefined) patch.system_append = valueToText(interpolate(ctx, cfg.system_append));
      if (cfg.reasoning_effort !== undefined) patch.reasoning_effort = String(cfg.reasoning_effort || '').toLowerCase();
      if (cfg.temperature !== undefined) patch.temperature = Number(cfg.temperature);
      if (cfg.max_tokens !== undefined) patch.max_tokens = Math.floor(Number(cfg.max_tokens));
      ctx.directives.patch = { ...(ctx.directives.patch || {}), ...patch };
      return { patch };
    }
    default:
      throw new Error(`未知动作类型: ${action.type}`);
  }
}

function resolveOutput(ctx, config) {
  const outputCfg = config?.output || {};
  let value = ctx.lastOutput;
  if (outputCfg.source) {
    value = resolvePath(ctx, outputCfg.source);
  }
  const format = outputCfg.format || 'auto';
  if (format === 'text') {
    return { value: valueToText(value), format: 'text' };
  }
  if (format === 'json') {
    return { value: safeClone(value, MAX_OUTPUT_BYTES), format: 'json' };
  }
  if (value && typeof value === 'object' && typeof value.text === 'string') {
    return { value: value.text, format: 'text', structured: value };
  }
  return { value: safeClone(value, MAX_OUTPUT_BYTES), format: 'auto' };
}

/**
 * 执行快捷指令。
 * @param {object} opts { db, userId, shortcut, trigger, triggerType, input, request, agent, apiKeyId, sessionKey, dryRun, isAdmin, signal, timeoutMs }
 */
async function runShortcut(opts = {}) {
  const {
    db = pool,
    userId,
    shortcut,
    trigger = null,
    triggerType = 'manual',
    input = null,
    request = null,
    agent = '',
    apiKeyId = 0,
    sessionKey = '',
    dryRun = false,
    isAdmin = false,
    signal = null,
    timeoutMs = MAX_DURATION_MS,
  } = opts;
  if (!userId) throw new Error('缺少用户');
  if (!shortcut) throw new Error('快捷指令不存在');
  if (shortcut.enabled === false) throw new Error('快捷指令已停用');

  let runId = null;
  let startedAt = Date.now();
  if (!dryRun) {
    const r = await db.query(
      `INSERT INTO shortcut_runs (shortcut_id, user_id, trigger_id, trigger_type, status, input, started_at)
       VALUES ($1, $2, $3, $4, 'running', $5::jsonb, NOW()) RETURNING id`,
      [shortcut.id, userId, trigger?.id || null, triggerType, JSON.stringify(safeClone(input, 64 * 1024) ?? {})]
    );
    runId = r.rows[0]?.id || null;
    startedAt = Date.now();
  }

  const ctx = {
    db,
    userId,
    runId,
    input: input ?? null,
    trigger: { type: triggerType, id: trigger?.id || '', config: trigger?.config || {} },
    request: request || null,
    variables: { ...(shortcut.config?.variables || {}) },
    stepOutputs: new Map(),
    lastOutput: null,
    directives: { queue: null, patch: null, routeMeta: null },
    stepCount: 0,
    deadline: startedAt + Math.min(MAX_DURATION_MS, Math.max(2000, Number(timeoutMs) || MAX_DURATION_MS)),
  };
  const env = {
    db,
    shortcut,
    trigger,
    triggerType,
    request,
    agent,
    apiKeyId,
    sessionKey,
    dryRun: dryRun === true,
    isAdmin: isAdmin === true,
    signal,
  };

  let status = 'success';
  let errorText = '';
  let finalOutput = null;
  try {
    const last = await runActionList(ctx, shortcut.config?.actions || [], env);
    if (last !== undefined) ctx.lastOutput = last;
    const resolved = resolveOutput(ctx, shortcut.config || {});
    finalOutput = resolved.value;
    if (!dryRun && finalOutput && typeof finalOutput === 'object' && finalOutput.file && finalOutput.file.base64) {
      const raw = Buffer.from(String(finalOutput.file.base64), 'base64');
      if (raw.length <= MAX_ARTIFACT_BYTES) {
        await db.query(
          `INSERT INTO shortcut_run_artifacts (run_id, name, mime, size, content) VALUES ($1, $2, $3, $4, $5)`,
          [runId, asString(finalOutput.file.name || 'output.txt', 255), asString(finalOutput.file.mime || 'application/octet-stream', 128), raw.length, raw]
        ).catch(() => {});
        delete finalOutput.file.base64;
      }
    }
  } catch (error) {
    status = 'failed';
    errorText = String(error.message || error).slice(0, 1000);
  }

  const finishedAt = Date.now();
  const durationMs = Math.max(0, finishedAt - startedAt);
  if (!dryRun && runId) {
    await db.query(
      `UPDATE shortcut_runs SET status = $2, output = $3::jsonb, error = $4, finished_at = NOW(), duration_ms = $5 WHERE id = $1`,
      [runId, status, JSON.stringify(safeClone(finalOutput, 256 * 1024)), errorText || null, durationMs]
    ).catch(() => {});
  }
  if (status === 'failed') {
    const err = new Error(errorText || '快捷指令执行失败');
    err.runId = runId;
    err.status = status;
    err.steps = ctx.stepCount;
    throw err;
  }
  return {
    runId,
    shortcutId: shortcut.id,
    status,
    output: finalOutput,
    variables: ctx.variables,
    queue: ctx.directives.queue,
    requestPatch: ctx.directives.patch,
    routeMeta: ctx.directives.routeMeta,
    steps: ctx.stepCount,
    durationMs,
    dryRun: dryRun === true,
  };
}

module.exports = {
  runShortcut,
  interpolate,
  resolvePath,
  compareCondition,
  safeClone,
  valueToText,
};
