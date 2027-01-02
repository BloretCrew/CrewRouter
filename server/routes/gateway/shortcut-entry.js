'use strict';

// 网关快捷指令入口：
// - 虚拟模型请求（virtual/<id> / 旧 group/<id>）执行其 virtual_model 触发器
// - 网关请求条件触发（仅本人快捷指令，按本人权限执行）
// - 同步路由队列覆盖 / 请求参数改写 / 直接返回响应 / 旁路异步动作

const crypto = require('crypto');
const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { loadShortcutWithTriggers, buildGatewayContext, matchGatewayTrigger } = require('../../utils/shortcut-triggers');
const { isNewTurn } = require('../../utils/shortcut-route-engine');
const { runShortcut } = require('../../utils/shortcut-runner');
const { loadUserCatalog, lastUserText } = require('../../utils/shortcut-route-engine');
const { findVirtualModel, virtualModelIdFromRef, virtualModelRef } = require('../../utils/virtual-models');
const { MAX_DURATION_MS } = require('../../utils/shortcut-validation');

function sessionKeyForRequest(req, requestSource) {
  try {
    const attribution = require('../../utils/attribution').extractAttribution(req);
    const { extractRequestIdentity } = require('../../utils/session-identity');
    const identity = extractRequestIdentity(req, { requestSource, attribution });
    return identity?.logicalSessionKey || '';
  } catch (_) {
    return '';
  }
}

function requestSourceOf(req, fallback = 'unknown') {
  try {
    const { clientMetaFromReq } = require('../../utils/request-source');
    return clientMetaFromReq(req, { requestSource: fallback }).requestSource || fallback;
  } catch (_) {
    return fallback || 'unknown';
  }
}

function requestedModelOf(req, meta = {}) {
  return String(
    meta.requestedModel
    || req?._requestedModel
    || req?.body?.model
    || req?.params?.model
    || ''
  ).trim();
}

async function authorizedModelIds(db, userId) {
  try {
    const { catalog } = await loadUserCatalog(db, userId);
    return new Set(catalog.map(m => m.id));
  } catch (_) {
    return new Set();
  }
}

function sanitizeQueue(db, userId, members) {
  return (Array.isArray(members) ? members : [])
    .map(id => String(id || '').trim())
    .filter(id => id && !virtualModelIdFromRef(id));
}

function extractOutputText(output) {
  if (output == null) return '';
  if (typeof output === 'string') return output;
  if (typeof output === 'object') {
    if (typeof output.text === 'string') return output.text;
    if (typeof output.content === 'string') return output.content;
    if (typeof output.output === 'string') return output.output;
    if (output.response !== undefined) {
      if (typeof output.response === 'string') return output.response;
      if (output.response && typeof output.response === 'object' && typeof output.response.text === 'string') return output.response.text;
    }
    if (output.json !== undefined) return JSON.stringify(output.json);
    if (output.body !== undefined) return typeof output.body === 'string' ? output.body : JSON.stringify(output.body);
    if (output.result !== undefined) return typeof output.result === 'string' ? output.result : JSON.stringify(output.result);
    return JSON.stringify(output);
  }
  return String(output);
}

function isInterceptResult(result, shortcut) {
  const output = result?.output;
  if (output == null || output === '') return false;
  const explicit = Boolean(shortcut?.config?.output?.source);
  if (explicit) return true;
  if (Array.isArray(result.queue) && result.queue.length) return false;
  if (result.requestPatch && !(output && (typeof output.text === 'string' || output.response !== undefined))) return false;
  if (typeof output === 'string') return true;
  if (typeof output === 'object') {
    if (typeof output.text === 'string') return true;
    if (output.status !== undefined && (output.body !== undefined || output.error !== undefined || output.format !== undefined)) return true;
    if (output.response !== undefined) return true;
    if (output.tool !== undefined) return true;
    if (output.status !== undefined && output.text !== undefined) return true;
    if (Array.isArray(output.members)) return false;
    if (output.patch && Object.keys(output).length === 1) return false;
    if (output.sent === true) return false;
  }
  return false;
}

function applyBodyPatch(body, patch, protocol) {
  if (!body || typeof body !== 'object' || !patch) return;
  if (patch.system !== undefined || patch.system_append !== undefined) {
    if (protocol === 'anthropic') {
      const current = typeof body.system === 'string' ? body.system : '';
      const next = patch.system !== undefined ? String(patch.system) : `${current}${current && patch.system_append ? '\n' : ''}${patch.system_append || ''}`;
      if (next) body.system = next;
      else delete body.system;
    } else if (protocol === 'responses') {
      const current = typeof body.instructions === 'string' ? body.instructions : '';
      const next = patch.system !== undefined ? String(patch.system) : `${current}${current && patch.system_append ? '\n' : ''}${patch.system_append || ''}`;
      if (next) body.instructions = next;
      else delete body.instructions;
    } else {
      if (!Array.isArray(body.messages)) body.messages = [];
      if (patch.system !== undefined) {
        body.messages = body.messages.filter(m => !m || m.role !== 'system');
      }
      const append = patch.system !== undefined ? patch.system : patch.system_append;
      if (append) body.messages.unshift({ role: 'system', content: String(append) });
    }
  }
  if (patch.reasoning_effort !== undefined) {
    if (patch.reasoning_effort) body.reasoning_effort = patch.reasoning_effort;
    else delete body.reasoning_effort;
    if (body.reasoning && typeof body.reasoning === 'object') {
      if (patch.reasoning_effort) body.reasoning.effort = patch.reasoning_effort;
      else delete body.reasoning.effort;
    }
  }
  if (patch.temperature !== undefined) body.temperature = patch.temperature;
  if (patch.max_tokens !== undefined) {
    body.max_tokens = patch.max_tokens;
    if (protocol === 'responses') body.max_output_tokens = patch.max_tokens;
  }
  if (patch.top_p !== undefined) body.top_p = patch.top_p;
  if (patch.stop !== undefined) body.stop = patch.stop;
  if (patch.tools !== undefined) body.tools = patch.tools;
  if (patch.tool_choice !== undefined) body.tool_choice = patch.tool_choice;
  if (patch.response_format !== undefined) body.response_format = patch.response_format;
  if (patch.metadata !== undefined) body.metadata = patch.metadata;
  if (patch.headers !== undefined && patch.headers && typeof patch.headers === 'object') {
    // 请求头改写由调用方在请求进入上游前合并
    if (!body._shortcutHeaders || typeof body._shortcutHeaders !== 'object') body._shortcutHeaders = {};
    Object.assign(body._shortcutHeaders, patch.headers);
  }
  if (patch.messages_mode === 'trim' && Array.isArray(body.messages)) {
    const max = Math.max(1, Math.min(1000, Number(patch.max_messages) || 20));
    if (body.messages.length > max) {
      const systemMsgs = body.messages.filter(m => m && m.role === 'system');
      const rest = body.messages.filter(m => !m || m.role !== 'system');
      body.messages = [...systemMsgs, ...rest.slice(-Math.max(1, max - systemMsgs.length))];
    }
  }
  if (Array.isArray(patch.redact_patterns) && patch.redact_patterns.length) {
    const patterns = [];
    for (const p of patch.redact_patterns) {
      try { patterns.push(new RegExp(String(p), 'gi')); } catch (_) { /* 忽略无效正则 */ }
    }
    const scrub = (value) => {
      if (typeof value === 'string') {
        let out = value;
        for (const re of patterns) out = out.replace(re, '[redacted]');
        return out;
      }
      if (Array.isArray(value)) return value.map(scrub);
      if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = scrub(v);
        return out;
      }
      return value;
    };
    if (Array.isArray(body.messages)) body.messages = scrub(body.messages);
    if (typeof body.input === 'string') body.input = scrub(body.input);
  }
}

function applyModelPatch(body, patch, protocol, req, meta) {
  if (!patch || patch.model === undefined) return;
  const model = String(patch.model || '').trim();
  if (!model) return;
  if (virtualModelIdFromRef(model)) return; // 不允许把请求改写到虚拟模型，避免递归
  if (body && typeof body === 'object') body.model = model;
  if (req) req._requestedModel = model;
  if (meta) meta.requestedModel = model;
}

function sendShortcutResponse(req, res, output, meta = {}) {
  const protocol = String(meta.protocol || 'openai').toLowerCase();
  if (output && typeof output === 'object' && output.status !== undefined
      && (output.format !== undefined || output.response !== undefined || output.error !== undefined)) {
    const status = Math.max(100, Math.min(599, Number(output.status) || 200));
    if (output.headers && typeof output.headers === 'object') {
      for (const [k, v] of Object.entries(output.headers)) {
        try { res.setHeader(k, String(v)); } catch (_) { /* 忽略非法响应头 */ }
      }
    }
    if (output.error !== undefined && output.format === undefined) {
      res.status(status).json({ error: { message: String(output.error), type: 'shortcut_reject' } });
      return;
    }
    if (output.format === 'json' || (output.body && typeof output.body === 'object')) {
      res.status(status).json(output.body !== undefined ? output.body : output.response);
      return;
    }
    res.status(status).send(output.body !== undefined ? String(output.body) : String(output.response ?? ''));
    return;
  }
  const text = extractOutputText(output);
  const model = String(meta.requestedModel || requestedModelOf(req, meta) || 'shortcut');
  const now = Math.floor(Date.now() / 1000);
  const id = `shortcut-${crypto.randomBytes(8).toString('hex')}`;
  const stream = req?.body?.stream === true;
  const tokens = Math.max(1, Math.ceil(text.length / 4));

  if (protocol === 'anthropic') {
    if (stream) {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      const writeEvent = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      writeEvent('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
      writeEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      writeEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
      writeEvent('content_block_stop', { type: 'content_block_stop', index: 0 });
      writeEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: tokens } });
      writeEvent('message_stop', { type: 'message_stop' });
      res.end();
      return;
    }
    res.status(200).json({
      id, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: tokens },
    });
    return;
  }

  if (protocol === 'responses') {
    if (stream) {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      emit('response.created', { type: 'response.created', response: { id, object: 'response', created_at: now, model, status: 'in_progress', output: [] } });
      emit('response.output_text.delta', { type: 'response.output_text.delta', item_id: id, output_index: 0, content_index: 0, delta: text });
      emit('response.completed', { type: 'response.completed', response: { id, object: 'response', created_at: now, model, status: 'completed', output: [{ type: 'message', id, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }], usage: { input_tokens: 0, output_tokens: tokens, total_tokens: tokens } } });
      res.end();
      return;
    }
    res.status(200).json({
      id, object: 'response', created_at: now, model, status: 'completed',
      output: [{ type: 'message', id: `${id}_msg`, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }],
      output_text: text,
      usage: { input_tokens: 0, output_tokens: tokens, total_tokens: tokens },
    });
    return;
  }

  if (protocol === 'gemini') {
    const body = {
      candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 0, candidatesTokenCount: tokens, totalTokenCount: tokens },
    };
    res.status(200).json(body);
    return;
  }

  // OpenAI Chat Completions（含 interactions 等兼容入口）
  if (stream) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    const chunk = {
      id, object: 'chat.completion.chunk', created: now, model,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: now, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: tokens, total_tokens: tokens } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  res.status(200).json({
    id, object: 'chat.completion', created: now, model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: tokens, total_tokens: tokens },
  });
}

async function runOneShortcut({ db, userId, shortcut, trigger, triggerType, req, input, meta, isAdmin, sessionKey }) {
  return runShortcut({
    db,
    userId,
    shortcut,
    trigger,
    triggerType,
    input,
    request: { body: req?.body || {}, headers: req?.headers || {} },
    agent: String(meta.agent || '').trim(),
    apiKeyId: req?.apiUser?.keyId || 0,
    sessionKey,
    isAdmin,
    timeoutMs: Math.min(MAX_DURATION_MS, 60000),
  });
}

/**
 * 网关请求入口：处理虚拟模型请求与网关条件触发。
 * @returns {Promise<{handled: boolean}>} handled=true 表示已直接写出响应
 */
async function applyShortcutEntry(req, res, meta = {}) {
  if (!req?.apiUser?.userId) return { handled: false };
  const db = pool;
  const userId = req.apiUser.userId;
  const isAdmin = req.apiUser.isAdmin === true;
  const requestSource = requestSourceOf(req, meta.requestSource || 'unknown');
  const sessionKey = sessionKeyForRequest(req, requestSource);
  let requestedModel = requestedModelOf(req, meta);
  if (!requestedModel) {
    const configured = [...(Array.isArray(req.apiUser.modelQueue) ? req.apiUser.modelQueue : []), req.apiUser.currentModelId].filter(Boolean);
    requestedModel = String(configured.find(id => virtualModelIdFromRef(id)) || '').trim();
  }
  const protocol = String(meta.protocol || 'openai').toLowerCase();
  const entryMeta = {
    shortcut_id: '',
    trigger_type: '',
    trigger_id: '',
    virtual_model_id: '',
    action: '',
    priority: 100,
    requested_ref: requestedModel || '',
  };

  const applyResult = async (result, shortcut, triggerType, trigger) => {
    let applied = false;
    if (result.reject && result.reject.status) {
      req._shortcutMeta = {
        ...entryMeta,
        shortcut_id: shortcut.id,
        trigger_type: triggerType,
        trigger_id: trigger?.id || '',
        action: result.routeMeta?.action_id || shortcut.config?.actions?.[0]?.id || '',
        meta: result.routeMeta || null,
      };
      await finishShortcutMeta(req, entryMeta, shortcut.id, triggerType, trigger, result);
      res.status(Math.max(400, Math.min(599, Number(result.reject.status) || 403))).json({
        error: { message: String(result.reject.message || '请求已被快捷指令拒绝'), type: 'shortcut_reject' },
      });
      return true;
    }
    if (result.responseTransform) req._shortcutResponseTransform = result.responseTransform;
    // 1. 路由队列
    if (Array.isArray(result.queue) && result.queue.length) {
      const allowed = await authorizedModelIds(db, userId);
      const valid = result.queue.filter(id => allowed.has(id));
      if (valid.length) {
        req._shortcutQueue = [...new Set(valid)];
        applied = true;
      } else {
        Logger.warn(`[Shortcut] 快捷指令 ${shortcut.id} 路由成员均不可用，忽略队列覆盖`);
      }
    }
    // 2. 请求改写
    if (result.requestPatch && Object.keys(result.requestPatch).length) {
      const patch = { ...result.requestPatch };
      if (patch.model !== undefined) {
        const model = String(patch.model || '').trim();
        const allowed = model ? await authorizedModelIds(db, userId) : new Set();
        if (!model || virtualModelIdFromRef(model) || !allowed.has(model)) {
          Logger.warn(`[Shortcut] 快捷指令 ${shortcut.id} 试图改写为未授权模型 ${model || '(空)'}，已忽略该字段`);
          delete patch.model;
        } else {
          req._shortcutQueue = [model];
        }
      }
      if (Object.keys(patch).length) {
        applyModelPatch(req.body, patch, protocol, req, meta);
        applyBodyPatch(req.body, patch, protocol);
        applied = true;
      }
    }
    // 3. 直接返回
    if (isInterceptResult(result, shortcut)) {
      req._shortcutMeta = {
        ...entryMeta,
        shortcut_id: shortcut.id,
        trigger_type: triggerType,
        trigger_id: trigger?.id || '',
        action: result.routeMeta?.action_id || shortcut.config?.actions?.[0]?.id || '',
        meta: result.routeMeta || null,
      };
      await finishShortcutMeta(req, entryMeta, shortcut.id, triggerType, trigger, result);
      sendShortcutResponse(req, res, result.output, { ...meta, protocol, requestedModel: req._requestedModel || requestedModel });
      return true;
    }
    if (!applied && !result.output) return false;
    await finishShortcutMeta(req, entryMeta, shortcut.id, triggerType, trigger, result);
    return false;
  };

  async function finishShortcutMeta(targetReq, base, shortcutId, triggerType, trigger, result) {
    const next = {
      ...base,
      shortcut_id: shortcutId,
      trigger_type: triggerType,
      trigger_id: trigger?.id || '',
      action: result.routeMeta?.action_id || '',
      rule: result.routeMeta?.rule || 0,
      strategy: result.routeMeta?.strategy || '',
      intent: result.routeMeta?.intent || '',
      classifier_used: result.routeMeta?.classifierUsed || '',
      requested_ref: requestedModel || base.requested_ref || '',
    };
    targetReq._shortcutMeta = next;
    targetReq._shortcutMemberMeta = { ...(targetReq._shortcutMemberMeta || {}), [shortcutId]: next };
  }

  // 虚拟模型触发器
  const virtualId = virtualModelIdFromRef(requestedModel);
  if (virtualId) {
    try {
      const found = await findVirtualModel(db, userId, requestedModel);
      if (found && found.row.enabled !== false && found.row.trigger_enabled !== false) {
        const shortcut = await loadShortcutWithTriggers(db, found.row.id, { userId });
        const trigger = shortcut ? (shortcut.triggers || []).find(t => t.id === found.row.trigger_id && t.type === 'virtual_model' && t.enabled !== false) : null;
        if (shortcut && shortcut.enabled !== false && shortcut.draft !== true && trigger) {
          const text = lastUserText(req.body || {});
          const input = { model: virtualModelRef(shortcut.id), text };
          const result = await runOneShortcut({
            db, userId, shortcut, trigger, triggerType: 'virtual_model', req, input, meta: { ...meta, agent: requestSource }, isAdmin, sessionKey,
          });
          const handled = await applyResult(result, shortcut, 'virtual_model', trigger);
          if (handled) return { handled: true };
          if (entryMeta.virtual_model_id === '') entryMeta.virtual_model_id = shortcut.id;
        }
      }
    } catch (error) {
      Logger.warn(`[Shortcut] 虚拟模型 ${requestedModel} 执行失败，按原请求继续: ${error.message}`);
    }
  }

  // 网关条件触发器（仅本人快捷指令）
  let rows = [];
  try {
    const r = await db.query(
      `SELECT s.*, t.id AS trigger_row_id, t.type AS trigger_row_type, t.config AS trigger_row_config
         FROM shortcuts s
         JOIN shortcut_triggers t ON t.shortcut_id = s.id
        WHERE s.user_id = $1 AND s.enabled = TRUE AND s.draft = FALSE AND t.enabled = TRUE AND t.type IN ('gateway', 'chat_command')
        ORDER BY COALESCE(NULLIF(t.config->>'priority', '')::int, 100) ASC, s.id ASC
        LIMIT 100`,
      [userId]
    );
    rows = r.rows;
  } catch (_) {
    rows = [];
  }
  if (!rows.length) return { handled: false };

  const baseCtx = buildGatewayContext(req.body || {}, {
    agent: requestSource,
    headers: req.headers || {},
    protocol,
    stream: req.body?.stream === true,
    apiKeyId: req.apiUser?.keyId || '',
    newTurn: isNewTurn(req.body || {}),
  });
  for (const row of rows) {
    const triggerConfig = row.trigger_row_config && typeof row.trigger_row_config === 'object' ? row.trigger_row_config : {};
    const triggerType = row.trigger_row_type || 'gateway';
    let chatArgs = '';
    if (triggerType === 'chat_command') {
      const { matchChatCommandTrigger } = require('../../utils/shortcut-triggers');
      const chat = matchChatCommandTrigger(triggerConfig, baseCtx);
      if (!chat.matched) continue;
      chatArgs = chat.args;
    }
    let matchCtx = baseCtx;
    if (triggerConfig.conditions?.intent && triggerConfig.classifier) {
      try {
        const { classifyIntent } = require('../../utils/shortcut-route-classifier');
        const { INTENT_HARD, INTENT_EASY } = require('../../utils/shortcut-route-templates');
        const classified = await classifyIntent(
          { id: row.id, classifier: triggerConfig.classifier },
          [INTENT_HARD, INTENT_EASY],
          baseCtx.userText,
          { db, apiKeyId: req.apiUser.keyId || 0, userId, requestBody: req.body || {}, groupMeta: { shortcutId: row.id, scope: 'gateway' } }
        );
        matchCtx = { ...baseCtx, intent: classified.intent || '' };
      } catch (error) {
        Logger.warn(`[Shortcut] 网关触发意图分类失败 ${row.id}: ${error.message}`);
      }
    }
    if (triggerType === 'gateway' && !matchGatewayTrigger(triggerConfig, matchCtx, requestedModel)) continue;
    const shortcut = await loadShortcutWithTriggers(db, row.id, { userId });
    if (!shortcut || shortcut.enabled === false || shortcut.draft === true) continue;
    const trigger = (shortcut.triggers || []).find(t => t.id === row.trigger_row_id);
    if (!trigger || trigger.enabled === false) continue;
    const delivery = String(triggerConfig.delivery || 'auto').toLowerCase();
    const input = { text: baseCtx.userText, model: requestedModel, request_type: meta.requestType || protocol, ...(chatArgs ? { args: chatArgs, command: triggerConfig.command || '' } : {}) };

    if (delivery === 'sidecar') {
      const run = async () => {
        try {
          await runOneShortcut({ db, userId, shortcut, trigger, triggerType, req, input, meta: { ...meta, agent: requestSource }, isAdmin, sessionKey });
        } catch (error) {
          Logger.warn(`[Shortcut] 网关旁路快捷指令 ${shortcut.id} 失败: ${error.message}`);
        }
      };
      setImmediate(() => { void run(); });
      entryMeta.shortcut_id = entryMeta.shortcut_id || shortcut.id;
      entryMeta.trigger_type = entryMeta.trigger_type || triggerType;
      entryMeta.trigger_id = entryMeta.trigger_id || trigger.id;
      req._shortcutMeta = { ...entryMeta, delivery: 'sidecar' };
      continue;
    }

    try {
      const result = await runOneShortcut({
        db, userId, shortcut, trigger, triggerType, req, input, meta: { ...meta, agent: requestSource }, isAdmin, sessionKey,
      });
      const handled = await applyResult(result, shortcut, triggerType, trigger);
      if (handled) return { handled: true };
    } catch (error) {
      Logger.warn(`[Shortcut] 网关快捷指令 ${shortcut.id} 执行失败: ${error.message}`);
    }
  }
  return { handled: false };
}

/**
 * 模型解析阶段：展开来自 Key 队列/映射中的虚拟模型引用（含旧 group/<id>）。
 * 兼容现有 resolveRoutingGroupsForRequest 的调用签名与返回值。
 */
async function resolveShortcutQueueForRequest(req, resolved, options = {}) {
  const queue = Array.isArray(resolved?.queue) ? resolved.queue : [];
  if (req?._shortcutQueue && req._shortcutQueue.length) {
    return {
      ...resolved,
      queue: [...new Set(req._shortcutQueue)],
      routing: { ...(resolved.routing || {}), binding_source: 'shortcut_override', bound_model: req._shortcutQueue[0] || null },
    };
  }
  if (!queue.some(id => virtualModelIdFromRef(id))) return resolved;
  const db = options.db || pool;
  const userId = req?.apiUser?.userId;
  if (!userId) return resolved;
  const requestSource = requestSourceOf(req, resolved.requestSource || 'unknown');
  const sessionKey = sessionKeyForRequest(req, requestSource);
  const isAdmin = req?.apiUser?.isAdmin === true;
  const outQueue = [];
  let expandedRef = '';
  for (const entry of queue) {
    const vid = virtualModelIdFromRef(entry);
    if (!vid) {
      outQueue.push(entry);
      continue;
    }
    try {
      const found = await findVirtualModel(db, userId, entry);
      if (!found || found.row.enabled === false || found.row.trigger_enabled === false) {
        outQueue.push(entry);
        continue;
      }
      const shortcut = await loadShortcutWithTriggers(db, found.row.id, { userId });
      const trigger = shortcut ? (shortcut.triggers || []).find(t => t.id === found.row.trigger_id && t.type === 'virtual_model') : null;
      if (!shortcut || shortcut.enabled === false || shortcut.draft === true || !trigger) {
        outQueue.push(entry);
        continue;
      }
      const text = lastUserText(req.body || {});
      const result = await runOneShortcut({
        db, userId, shortcut, trigger, triggerType: 'virtual_model', req,
        input: { model: virtualModelRef(shortcut.id), text },
        meta: { agent: requestSource }, isAdmin, sessionKey,
      });
      if (Array.isArray(result.queue) && result.queue.length) {
        const allowed = await authorizedModelIds(db, userId);
        const validMembers = result.queue.filter(member => allowed.has(member));
        for (const member of validMembers) outQueue.push(member);
        if (validMembers.length && !expandedRef) expandedRef = entry;
        req._shortcutMeta = { shortcut_id: shortcut.id, trigger_type: 'virtual_model', trigger_id: trigger.id, virtual_model_id: shortcut.id, bound_ref: entry, ...(result.routeMeta || {}) };
      } else {
        outQueue.push(entry);
      }
    } catch (error) {
      Logger.warn(`[Shortcut] 展开 ${entry} 失败，按原值尝试: ${error.message}`);
      outQueue.push(entry);
    }
  }
  const routing = expandedRef
    ? { ...(resolved.routing || {}), binding_source: 'virtual_expand', bound_model: expandedRef }
    : resolved.routing;
  return { ...resolved, queue: [...new Set(outQueue)], ...(routing ? { routing } : {}) };
}

module.exports = {
  applyShortcutEntry,
  resolveShortcutQueueForRequest,
  sessionKeyForRequest,
  sendShortcutResponse,
  extractOutputText,
  isInterceptResult,
  applyBodyPatch,
  resolveRoutingGroupsForRequest: resolveShortcutQueueForRequest,
};
