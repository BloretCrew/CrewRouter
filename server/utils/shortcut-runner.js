'use strict';

// 快捷指令执行器：按顺序执行动作链，维护变量/上一步输出/魔法变量，记录运行与步骤日志。
// 同一套执行器用于手动运行、定时触发、Webhook、网关/虚拟模型触发与 AI 草稿预览。

const { pool } = require('../models/database');
const Logger = require('../logger');
const { validateUrl } = require('./url-validator');
const { pinnedFetchValidated } = require('../proxy-pool');
const { normalizeRule } = require('./shortcut-route-rules');
const { expandRoute, loadUserCatalog } = require('./shortcut-route-engine');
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
  MAX_LOOP_ITERATIONS,
  MAX_PARALLEL,
  MAX_SUBFLOW_DEPTH,
  asString,
  ACTION_TYPES,
} = require('./shortcut-validation');
const {
  valueToText,
  toText,
  getPath,
  resolvePath,
  interpolate,
  compareCondition,
} = require('./shortcut-expression');
const {
  handleAction,
  sleep,
} = require('./shortcut-action-handlers');
const { ACTION_TYPES: REGISTRY_ACTION_TYPES } = require('./shortcut-registry');

const STEP_TYPES = new Set(ACTION_TYPES || REGISTRY_ACTION_TYPES);
const activeRuns = new Map();

function cancelShortcutRun(runId) {
  const controller = activeRuns.get(Number(runId));
  if (!controller) return false;
  try { controller.abort(); } catch (_) { /* ignore */ }
  return true;
}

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

function redactString(text, secrets) {
  if (!secrets || secrets.size === 0) return text;
  let out = String(text);
  const list = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const secret of list) out = out.split(secret).join('••••••');
  return out;
}

function redactValue(value, secrets, depth = 0) {
  if (!secrets || secrets.size === 0) return value;
  if (depth > 8) return value;
  if (typeof value === 'string') return redactString(value, secrets);
  if (Array.isArray(value)) return value.map(item => redactValue(item, secrets, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, secrets, depth + 1);
    return out;
  }
  return value;
}

function routeConfigFromAction(action, shortcut, ctx, membersOverride = null) {
  const cfg = action.config || {};
  return {
    id: shortcut.id,
    stateKey: `${shortcut.id}:${action.id}`,
    enabled: true,
    routing: cfg.routing || 'order',
    members: membersOverride || cfg.members || [],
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

function buildAuthHeaders(auth, headers) {
  if (!auth || typeof auth !== 'object') return;
  const type = String(auth.type || '').toLowerCase();
  if (type === 'bearer' && auth.token) headers.Authorization = `Bearer ${auth.token}`;
  else if (type === 'basic' && auth.username) {
    headers.Authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password || ''}`, 'utf8').toString('base64')}`;
  } else if (type === 'header' && auth.name) {
    headers[String(auth.name)] = String(auth.value || '');
  }
}

async function safeHttpFetch(ctx, action, env, dryRun) {
  const cfg = action.config || {};
  let url = String(interpolate(ctx, cfg.url) || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('HTTP 地址必须以 http:// 或 https:// 开头');
  const query = interpolate(ctx, cfg.query || {});
  if (query && typeof query === 'object' && Object.keys(query).length) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) qs.append(k, valueToText(v));
    }
    url += (url.includes('?') ? '&' : '?') + qs.toString();
  }
  if (dryRun) return { status: 0, ok: false, preview: true, text: '[preview]', json: null, headers: {} };
  const check = await validateUrl(url, { allowPrivate: false });
  if (!check.ok) throw new Error(check.error || 'HTTP 地址未通过安全校验');
  const headersIn = interpolate(ctx, cfg.headers || {});
  const headers = { 'User-Agent': 'CrewRouter-Shortcut/1.0', ...(headersIn && typeof headersIn === 'object' ? headersIn : {}) };
  buildAuthHeaders(interpolate(ctx, cfg.auth || null), headers);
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
  const out = {
    status: response.status,
    ok: response.ok === true,
    headers: Object.fromEntries((response.headers?.entries?.() || [])),
    text: text.slice(0, 128 * 1024),
    json,
    body: json != null ? json : text.slice(0, 128 * 1024),
  };
  if (cfg.response_path) out.data = getPath(json != null ? json : text, String(interpolate(ctx, cfg.response_path)));
  return out;
}

function childCtx(ctx, overrides = {}) {
  return {
    ...ctx,
    ...overrides,
    variables: { ...ctx.variables },
    stepOutputs: new Map(ctx.stepOutputs),
    budget: ctx.budget,
    secretValues: ctx.secretValues,
    registerSecret: ctx.registerSecret,
    returned: false,
    returnValue: undefined,
    lastOutput: null,
    stepCount: ctx.budget.steps,
  };
}

function mergeChild(ctx, child) {
  for (const [k, v] of child.stepOutputs.entries()) {
    if (!ctx.stepOutputs.has(k)) ctx.stepOutputs.set(k, v);
  }
  for (const [k, v] of Object.entries(child.variables)) {
    if (!Object.prototype.hasOwnProperty.call(ctx.variables, k)) ctx.variables[k] = v;
  }
  if (child.secretValues) {
    for (const s of child.secretValues) ctx.secretValues.add(s);
  }
}

function checkBudget(ctx) {
  if (ctx.signal?.aborted) throw new Error('已取消');
  if (ctx.budget.steps >= ctx.maxSteps) throw new Error(`执行步骤超过上限 ${ctx.maxSteps}`);
  if (Date.now() > ctx.deadline) throw new Error('快捷指令执行超时');
}

function nextStep(ctx) {
  checkBudget(ctx);
  ctx.budget.steps += 1;
  ctx.stepCount = ctx.budget.steps;
}

async function executeActionWithRetry(ctx, action, env) {
  const retryCfg = action.retry && typeof action.retry === 'object' ? action.retry : null;
  const attempts = Math.max(1, Math.min(10, Number(retryCfg?.max_attempts) || 1));
  const backoff = Math.max(0, Math.min(30000, Number(retryCfg?.backoff_ms) || 0));
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await runAction(ctx, action, env);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        if (!env.dryRun && backoff > 0) await sleep(backoff * attempt);
        continue;
      }
    }
  }
  throw lastError;
}

async function runOneAction(ctx, action, env) {
  const startedAt = Date.now();
  const stepInput = safeClone(ctx.lastOutput, 64 * 1024);
  let output = null;
  let error = null;
  try {
    output = await executeActionWithRetry(ctx, action, env);
    if (output !== undefined) {
      ctx.lastOutput = output;
      ctx.stepOutputs.set(action.id, output);
    }
    if (!env.dryRun) await recordStep(ctx, action, startedAt, Date.now(), stepInput, output, null, 'success');
    return { output };
  } catch (err) {
    error = err.message || String(err);
    const mode = action.on_error || 'stop';
    if (mode === 'continue') {
      output = { error };
      ctx.lastOutput = output;
      ctx.stepOutputs.set(action.id, output);
      if (!env.dryRun) await recordStep(ctx, action, startedAt, Date.now(), stepInput, null, error, 'failed');
      return { output };
    }
    if (mode === 'fallback' && Array.isArray(action.fallback) && action.fallback.length) {
      if (!env.dryRun) await recordStep(ctx, action, startedAt, Date.now(), stepInput, null, error, 'failed');
      const fb = await runActionList(ctx, action.fallback, env);
      return { output: fb };
    }
    if (!env.dryRun) await recordStep(ctx, action, startedAt, Date.now(), stepInput, null, error, 'failed');
    throw Object.assign(new Error(`${action.type} 动作失败: ${error}`), { cause: err, actionId: action.id });
  }
}

async function runActionList(ctx, actions, env) {
  let last = ctx.lastOutput;
  for (const action of actions) {
    if (!action || !STEP_TYPES.has(action.type)) continue;
    if (ctx.returned) break;
    nextStep(ctx);
    const res = await runOneAction(ctx, action, env);
    if (ctx.returned) {
      last = ctx.returnValue;
      break;
    }
    if (res.output !== undefined) last = res.output;
  }
  return last;
}

async function recordStep(ctx, action, startedAt, finishedAt, input, output, error, status) {
  if (!ctx.runId) return;
  try {
    const safeInput = redactValue(safeClone(input, 64 * 1024), ctx.secretValues);
    const safeOutput = redactValue(safeClone(output, 128 * 1024), ctx.secretValues);
    await ctx.db.query(
      `INSERT INTO shortcut_run_steps (run_id, step_index, action_id, action_type, status, input, output, error, started_at, finished_at, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, to_timestamp($9 / 1000.0), to_timestamp($10 / 1000.0), $11)`,
      [
        ctx.runId, ctx.budget.steps, action.id || '', action.type || '', status,
        JSON.stringify(safeInput), JSON.stringify(safeOutput),
        error ? redactString(String(error).slice(0, 1000), ctx.secretValues) : null,
        startedAt, finishedAt, Math.max(0, finishedAt - startedAt),
      ]
    );
  } catch (e) {
    Logger.warn(`[Shortcut] 记录步骤失败: ${e.message}`);
  }
}

async function runParallelPool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function runAction(ctx, action, env) {
  const cfg = action.config || {};
  switch (action.type) {
    case 'route': {
      const shortcut = env.shortcut;
      let members = cfg.members || [];
      const filters = cfg.member_filters && typeof cfg.member_filters === 'object' ? cfg.member_filters : null;
      if (filters && Object.keys(filters).length) {
        try {
          const { catalog } = await loadUserCatalog(ctx.db, ctx.userId);
          const byId = new Map(catalog.map(m => [m.id, m]));
          const providers = Array.isArray(filters.providers) ? filters.providers.map(String) : [];
          const billing = String(filters.billing_kind || '').trim();
          const maxOut = Number(filters.max_output_price);
          const filtered = members.filter(member => {
            const info = byId.get(member.model_id);
            if (!info) return true;
            if (providers.length && !providers.includes(info.providerId) && !providers.includes(info.providerName)) return false;
            if (billing && String(info.billingKind || '') !== billing) return false;
            if (Number.isFinite(maxOut) && maxOut > 0 && Number(info.out) > maxOut) return false;
            if (filters.requires_vision === true && info.supportsImages !== true) return false;
            if (filters.requires_reasoning === true && info.reasoning !== true) return false;
            return true;
          });
          if (filtered.length) members = filtered;
        } catch (error) {
          Logger.warn(`[Shortcut] 路由成员过滤失败，使用原成员: ${error.message}`);
        }
      }
      const route = routeConfigFromAction(action, shortcut, ctx, members);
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
      const promptText = toText(prompt);
      const systemValue = toText(system);
      const wantsJson = cfg.response_format === 'json' || cfg.json_schema;
      const systemText = wantsJson
        ? `${systemValue}${systemValue ? '\n' : ''}Return only valid JSON${cfg.json_schema ? ` matching this schema: ${JSON.stringify(cfg.json_schema)}` : ''}.`
        : systemValue;
      if (env.dryRun) {
        return { text: '[preview] 模型生成结果', model: cfg.model_id, dryRun: true, prompt: promptText };
      }
      const models = [cfg.model_id, ...(Array.isArray(cfg.fallback_models) ? cfg.fallback_models : [])].filter(Boolean);
      const callFn = env.deps?.callInternalLLM || callInternalLLM;
      let lastError;
      for (const modelId of models) {
        if (ctx.budget.llmCalls >= ctx.limits.max_llm_calls) throw new Error(`模型调用次数超过上限 ${ctx.limits.max_llm_calls}`);
        ctx.budget.llmCalls += 1;
        try {
          const result = await callFn({
            db: ctx.db,
            userId: ctx.userId,
            apiKeyId: env.apiKeyId || null,
            modelId,
            prompt: promptText,
            system: systemText,
            maxTokens: cfg.max_tokens,
            temperature: cfg.temperature ?? null,
            tools: cfg.tools || null,
            responseFormat: wantsJson
              ? (cfg.json_schema ? { type: 'json_schema', json_schema: { name: 'shortcut', schema: cfg.json_schema } } : { type: 'json_object' })
              : undefined,
            purpose: 'shortcut',
            timeoutMs: Math.min(60000, Math.max(5000, ctx.deadline - Date.now())),
            signal: env.signal || null,
          });
          const out = { text: result.content, model: result.model || modelId, usage: result.usage };
          if (wantsJson) {
            try { out.json = JSON.parse(String(result.content || '').trim()); } catch (_) { out.json = null; }
          }
          return out;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError || new Error('生成失败');
    }
    case 'if': {
      const matched = compareCondition(ctx, cfg.condition);
      const branch = matched ? cfg.then : cfg.else;
      const branchOutput = await runActionList(ctx, branch || [], env);
      return { matched, branch: matched ? 'then' : 'else', output: branchOutput };
    }
    case 'switch': {
      const value = valueToText(interpolate(ctx, cfg.value)).trim();
      const cases = Array.isArray(cfg.cases) ? cfg.cases : [];
      let idx = -1;
      for (let i = 0; i < cases.length; i += 1) {
        if (String(cases[i].match) === value) { idx = i; break; }
      }
      const actions = idx >= 0 ? cases[idx].actions : (cfg.default || []);
      const out = await runActionList(ctx, actions, env);
      return { matched: idx >= 0, case: idx, output: out };
    }
    case 'loop': {
      const raw = interpolate(ctx, cfg.items);
      let items;
      if (Array.isArray(raw)) items = raw;
      else if (typeof raw === 'string') {
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
        if (Array.isArray(parsed)) items = parsed;
        else if (Number(cfg.count) > 0) items = Array.from({ length: Number(cfg.count) }, (_, i) => i);
        else items = parsed ? [parsed] : [];
      } else if (Number(cfg.count) > 0) {
        items = Array.from({ length: Number(cfg.count) }, (_, i) => i);
      } else if (raw && typeof raw === 'object') {
        items = Object.values(raw);
      } else if (raw === undefined || raw === null) items = [];
      else items = [raw];
      const maxIter = Math.min(Number(cfg.max_iterations) || 50, ctx.limits.max_loop_iterations || MAX_LOOP_ITERATIONS);
      if (items.length > maxIter) throw new Error(`循环次数超过上限 ${maxIter}`);
      if (ctx.budget.loopIterations + items.length > (ctx.limits.max_loop_iterations || MAX_LOOP_ITERATIONS) * 10) {
        throw new Error('循环总次数超过预算');
      }
      ctx.budget.loopIterations += items.length;
      const concurrency = Math.max(1, Math.min(MAX_PARALLEL, Number(cfg.concurrency) || 1, ctx.limits.max_parallel || MAX_PARALLEL));
      let outputs;
      if (concurrency > 1) {
        outputs = await runParallelPool(items, concurrency, async (item, index) => {
          const child = childCtx(ctx);
          child.variables.index = index;
          child.variables.item = item;
          const out = await runActionList(child, cfg.actions || [], env);
          mergeChild(ctx, child);
          return out;
        });
      } else {
        outputs = [];
        for (let index = 0; index < items.length; index += 1) {
          checkBudget(ctx);
          ctx.variables.index = index;
          ctx.variables.item = items[index];
          outputs.push(await runActionList(ctx, cfg.actions || [], env));
        }
      }
      ctx.stepCount = ctx.budget.steps;
      return { items: outputs, count: outputs.length, output: outputs[outputs.length - 1] ?? null };
    }
    case 'parallel': {
      const branches = Array.isArray(cfg.branches) ? cfg.branches : [];
      const maxConc = Math.max(1, Math.min(MAX_PARALLEL, Number(cfg.max_concurrency) || 4, ctx.limits.max_parallel || MAX_PARALLEL));
      if (branches.length > (ctx.limits.max_parallel || MAX_PARALLEL)) throw new Error(`并行分支超过上限 ${ctx.limits.max_parallel || MAX_PARALLEL}`);
      ctx.budget.parallelBranches += branches.length;
      const outputs = await runParallelPool(branches, maxConc, async (branch) => {
        const child = childCtx(ctx);
        const out = await runActionList(child, branch.actions || [], env);
        mergeChild(ctx, child);
        return out;
      });
      const results = {};
      branches.forEach((branch, i) => { results[branch.id || `branch-${i + 1}`] = outputs[i]; });
      ctx.stepCount = ctx.budget.steps;
      return { results, count: branches.length, output: outputs[outputs.length - 1] ?? null };
    }
    case 'retry': {
      const attempts = Math.max(1, Math.min(10, Number(cfg.max_attempts) || 3));
      const backoff = Math.max(0, Math.min(30000, Number(cfg.backoff_ms) || 0));
      let lastError;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          const out = await runActionList(ctx, cfg.actions || [], env);
          return { attempts: attempt, output: out };
        } catch (error) {
          lastError = error;
          if (attempt < attempts && !env.dryRun && backoff > 0) await sleep(backoff * attempt);
        }
      }
      throw lastError;
    }
    case 'try_catch': {
      try {
        const out = await runActionList(ctx, cfg.actions || [], env);
        return { ok: true, output: out };
      } catch (error) {
        ctx.variables.error = error.message || String(error);
        const fallbackOut = await runActionList(ctx, cfg.catch || [], env);
        return { ok: false, error: error.message || String(error), output: fallbackOut };
      }
    }
    case 'call_shortcut': {
      const maxDepth = ctx.limits.max_subflow_depth || MAX_SUBFLOW_DEPTH;
      if ((env.depth || 0) >= maxDepth) throw new Error(`子流程调用深度超过上限 ${maxDepth}`);
      const shortcutId = valueToText(interpolate(ctx, cfg.shortcut_id)).trim();
      if (!shortcutId) throw new Error('缺少目标快捷指令 ID');
      const stack = Array.isArray(env.stack) ? env.stack : [];
      if (stack.includes(shortcutId) || shortcutId === env.shortcut?.id) throw new Error('子流程调用出现循环');
      const { loadShortcutWithTriggers } = require('./shortcut-triggers');
      const loader = env.deps?.loadShortcut || ((db, id, opts) => loadShortcutWithTriggers(db, id, opts));
      const target = await loader(ctx.db, shortcutId, { userId: ctx.userId });
      if (!target) throw new Error(`目标快捷指令不存在: ${shortcutId}`);
      const subInput = interpolate(ctx, cfg.input === undefined ? {} : cfg.input);
      const result = await runShortcut({
        db: ctx.db,
        userId: ctx.userId,
        shortcut: target,
        trigger: null,
        triggerType: 'subflow',
        input: subInput,
        dryRun: env.dryRun === true,
        deps: env.deps || null,
        depth: (env.depth || 0) + 1,
        stack: [...stack, shortcutId],
        isAdmin: env.isAdmin === true,
        signal: env.signal || null,
        timeoutMs: Math.max(1000, ctx.deadline - Date.now()),
        limits: ctx.limits,
        secrets: env.secrets || null,
      });
      return { shortcut_id: shortcutId, runId: result.runId, output: result.output, text: valueToText(result.output) };
    }
    case 'return': {
      const value = interpolate(ctx, cfg.value);
      ctx.returned = true;
      ctx.returnValue = value;
      return value;
    }
    case 'wait_until': {
      const untilText = valueToText(interpolate(ctx, cfg.until)).trim();
      const target = new Date(untilText);
      if (Number.isNaN(target.getTime())) throw new Error('无法解析等待时间');
      const maxWait = Math.min(Number(cfg.max_wait_ms) || 5000, Math.max(0, ctx.deadline - Date.now()));
      const waitMs = Math.max(0, Math.min(maxWait, target.getTime() - Date.now()));
      if (!env.dryRun && waitMs > 0) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, waitMs);
          timer.unref?.();
          if (env.signal) {
            const abort = () => { clearTimeout(timer); reject(new Error('已取消')); };
            if (env.signal.aborted) abort();
            else env.signal.addEventListener('abort', abort, { once: true });
          }
        });
      }
      return { waited_ms: env.dryRun ? 0 : waitMs, until: target.toISOString(), text: target.toISOString() };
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
    case 'set_variable': {
      const value = interpolate(ctx, cfg.value);
      ctx.variables[cfg.name] = value;
      return { name: cfg.name, value };
    }
    case 'format_text': {
      const text = toText(interpolate(ctx, cfg.template));
      return { text };
    }
    case 'http': {
      return await safeHttpFetch(ctx, action, env, env.dryRun);
    }
    case 'notify': {
      const title = toText(interpolate(ctx, cfg.title));
      const body = toText(interpolate(ctx, cfg.body));
      const channel = cfg.channel || 'all';
      if (env.dryRun) return { sent: true, dryRun: true, title, body, channel };
      const safeTitle = asString(title || '快捷指令通知', 200);
      const safeBody = asString(body, 4000);
      if (channel === 'inapp' || channel === 'all') {
        await createNotification(ctx.userId, 'shortcut', safeTitle, safeBody, { shortcut_id: env.shortcut?.id || '', run_id: ctx.runId || null, severity: cfg.severity || 'info' });
      }
      if (channel === 'bark' || channel === 'all') {
        await sendBark(ctx.userId, safeTitle, safeBody).catch(() => {});
      }
      try {
        dispatchPluginChannels({ userId: ctx.userId, type: 'shortcut', title: safeTitle, body: safeBody, metadata: { shortcut_id: env.shortcut?.id || '', severity: cfg.severity || 'info' } });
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
      if (cfg.model !== undefined) patch.model = toText(interpolate(ctx, cfg.model)).trim();
      if (cfg.system !== undefined) patch.system = toText(interpolate(ctx, cfg.system));
      if (cfg.system_append !== undefined) patch.system_append = toText(interpolate(ctx, cfg.system_append));
      if (cfg.reasoning_effort !== undefined) patch.reasoning_effort = String(cfg.reasoning_effort || '').toLowerCase();
      if (cfg.temperature !== undefined) patch.temperature = Number(cfg.temperature);
      if (cfg.max_tokens !== undefined) patch.max_tokens = Math.floor(Number(cfg.max_tokens));
      if (cfg.messages_mode !== undefined) patch.messages_mode = cfg.messages_mode;
      if (cfg.max_messages !== undefined) patch.max_messages = cfg.max_messages;
      if (cfg.redact_patterns !== undefined) patch.redact_patterns = cfg.redact_patterns;
      if (cfg.tools !== undefined) patch.tools = interpolate(ctx, cfg.tools);
      if (cfg.tool_choice !== undefined) patch.tool_choice = interpolate(ctx, cfg.tool_choice);
      if (cfg.response_format !== undefined) patch.response_format = interpolate(ctx, cfg.response_format);
      if (cfg.stop !== undefined) patch.stop = cfg.stop;
      if (cfg.top_p !== undefined) patch.top_p = cfg.top_p;
      if (cfg.metadata !== undefined) patch.metadata = interpolate(ctx, cfg.metadata);
      if (cfg.headers !== undefined) patch.headers = interpolate(ctx, cfg.headers);
      ctx.directives.patch = { ...(ctx.directives.patch || {}), ...patch };
      return { patch };
    }
    case 'respond': {
      const headers = interpolate(ctx, cfg.headers || {});
      let body = cfg.format === 'json' ? interpolate(ctx, cfg.body) : toText(interpolate(ctx, cfg.body));
      if (cfg.format === 'json' && typeof body === 'string') {
        try { body = JSON.parse(body); } catch (_) { /* 保留文本 */ }
      }
      const response = { status: Number(cfg.status) || 200, headers: headers && typeof headers === 'object' ? headers : {}, body, format: cfg.format || 'text' };
      ctx.directives.response = response;
      return { ...response, text: valueToText(body), response: body };
    }
    case 'reject': {
      const message = toText(interpolate(ctx, cfg.message || '请求已被快捷指令拒绝'));
      const status = Number(cfg.status) || 403;
      ctx.directives.reject = { status, message };
      return { status, error: message, text: message };
    }
    default: {
      const extended = await handleAction(ctx, action, env);
      if (extended !== undefined) return extended;
      throw new Error(`未知动作类型: ${action.type}`);
    }
  }
}

function resolveOutput(ctx, config) {
  const outputCfg = config?.output || {};
  let value = ctx.returned ? ctx.returnValue : ctx.lastOutput;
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
 * @param {object} opts { db, userId, shortcut, trigger, triggerType, input, request, agent, apiKeyId, sessionKey, dryRun, isAdmin, signal, timeoutMs, deps, depth, stack, limits, secrets }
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
    deps = null,
    depth = 0,
    stack = [],
    limits = null,
    secrets = null,
  } = opts;
  if (!userId) throw new Error('缺少用户');
  if (!shortcut) throw new Error('快捷指令不存在');
  if (shortcut.enabled === false) throw new Error('快捷指令已停用');
  const cfgLimits = shortcut.config?.limits && typeof shortcut.config.limits === 'object' ? shortcut.config.limits : {};
  const mergedLimits = { ...cfgLimits, ...(limits && typeof limits === 'object' ? limits : {}) };
  const maxSubflowDepth = Math.min(MAX_SUBFLOW_DEPTH, Number(mergedLimits.max_subflow_depth) || MAX_SUBFLOW_DEPTH);
  if (depth > maxSubflowDepth) throw new Error(`子流程调用深度超过上限 ${maxSubflowDepth}`);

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
  const runController = !dryRun ? new AbortController() : null;
  if (runController && runId) activeRuns.set(Number(runId), runController);
  let combinedSignal = signal || null;
  if (runController) {
    if (combinedSignal && typeof AbortSignal.any === 'function') combinedSignal = AbortSignal.any([combinedSignal, runController.signal]);
    else combinedSignal = runController.signal;
  }

  const ctxLimits = {
    max_steps: Math.min(MAX_STEPS, Number(mergedLimits.max_steps) || MAX_STEPS),
    max_duration_ms: Math.min(MAX_DURATION_MS, Number(mergedLimits.max_duration_ms) || MAX_DURATION_MS),
    max_loop_iterations: Math.min(MAX_LOOP_ITERATIONS, Number(mergedLimits.max_loop_iterations) || MAX_LOOP_ITERATIONS),
    max_parallel: Math.min(MAX_PARALLEL, Number(mergedLimits.max_parallel) || MAX_PARALLEL),
    max_subflow_depth: maxSubflowDepth,
    max_llm_calls: Math.max(1, Math.min(50, Number(mergedLimits.max_llm_calls) || 20)),
  };
  const budget = { steps: 0, llmCalls: 0, loopIterations: 0, parallelBranches: 0 };
  const secretValues = new Set();
  const secretMap = secrets && typeof secrets === 'object' ? { ...secrets } : {};
  for (const value of Object.values(secretMap)) {
    if (typeof value === 'string' && value) secretValues.add(value);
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
    directives: { queue: null, patch: null, routeMeta: null, response: null, reject: null, responseTransform: null },
    budget,
    stepCount: 0,
    maxSteps: ctxLimits.max_steps,
    limits: ctxLimits,
    deadline: startedAt + Math.min(ctxLimits.max_duration_ms, Math.max(2000, Number(timeoutMs) || MAX_DURATION_MS)),
    secrets: secretMap,
    secretValues,
    signal: combinedSignal,
    registerSecret: (value) => { if (typeof value === 'string' && value) secretValues.add(value); },
    returned: false,
    returnValue: undefined,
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
    signal: combinedSignal,
    deps: deps || {},
    depth: depth || 0,
    stack: Array.isArray(stack) ? stack : [],
    secrets: secretMap,
  };

  let status = 'success';
  let errorText = '';
  let finalOutput = null;
  try {
    const last = await runActionList(ctx, shortcut.config?.actions || [], env);
    if (!ctx.returned && last !== undefined) ctx.lastOutput = last;
    if (ctx.returned) ctx.lastOutput = ctx.returnValue;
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
    errorText = redactString(String(error.message || error).slice(0, 1000), secretValues);
  }

  if (runController && runId) activeRuns.delete(Number(runId));
  const finishedAt = Date.now();
  const durationMs = Math.max(0, finishedAt - startedAt);
  if (!dryRun && runId) {
    const persistedOutput = redactValue(safeClone(finalOutput, 256 * 1024), secretValues);
    await db.query(
      `UPDATE shortcut_runs SET status = $2, output = $3::jsonb, error = $4, finished_at = NOW(), duration_ms = $5 WHERE id = $1`,
      [runId, status, JSON.stringify(persistedOutput), errorText || null, durationMs]
    ).catch(() => {});
  }
  if (status === 'failed') {
    const err = new Error(errorText || '快捷指令执行失败');
    err.runId = runId;
    err.status = status;
    err.steps = budget.steps;
    throw err;
  }
  return {
    runId,
    shortcutId: shortcut.id,
    status,
    output: redactValue(finalOutput, secretValues),
    variables: redactValue(ctx.variables, secretValues),
    queue: ctx.directives.queue,
    requestPatch: ctx.directives.patch,
    routeMeta: ctx.directives.routeMeta,
    response: ctx.directives.response,
    reject: ctx.directives.reject,
    responseTransform: ctx.directives.responseTransform,
    steps: budget.steps,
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
  redactString,
  redactValue,
  runActionList,
  cancelShortcutRun,
};
