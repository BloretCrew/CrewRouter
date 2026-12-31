'use strict';

const express = require('express');
const { pool } = require('../models/database');
const { withReadSnapshot } = require('../utils/postgres-read-snapshot');
const { claimThread, decideApproval } = require('../utils/agent-state');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { upstreamUrl, validateUrl } = require('../utils/url-validator');
const { getPrimaryApiKey, buildKeyAttemptOrder } = require('../utils/provider-keys');
const { selectHealthyWeighted } = require('../utils/provider-selector');
const pluginHooks = require('../plugins/hooks');
const gatewayPluginPipeline = require('./gateway/plugin-pipeline');
const { loadPersistedEdition } = require('../utils/instance-edition');
const { logAction, ACTIONS } = require('../utils/audit-log');
const { ensureAgentSchema } = require('../utils/agent-schema');
const { getActiveMultiplierRule } = require('../utils/provider-multiplier-rules');
const {
  executeTool,
  validateToolCall,
  resolveToolDecision,
  redactSecrets,
  openAiTools,
  anthropicTools,
  systemPrompt
} = require('../utils/agent-tools');
const { buildApprovalPreview } = require('../utils/agent-approval-preview');
const {
  assertImageModel,
  assertImageSize,
  decodeImagePayload,
  isTestImageModel,
  TEST_IMAGE_PNG,
  sniffMime,
  imageUsageTokens,
  insertImage,
  getImageContent
} = require('../utils/agent-images');
const {
  parseModelResponse,
  extractUsage,
  replyAsTestModel,
  runManageLoop,
  toOpenAiMessages,
  toAnthropicMessages
} = require('../utils/agent-loop');
const { createModelIdentity, normalizeModel } = require('../utils/model-identity');
const { attachModelSeriesIcons } = require('../utils/model-series');
const { hub } = require('../utils/agent-connector-hub');
const { consumeRateLimit } = require('../utils/agent-connector-security');
const { recordAgentUsage, assertHasBalance, logAgentError } = require('../utils/agent-billing');
const {
  readAgentUploads,
  processUploads,
  bindAttachments,
  listThreadAttachments,
  deleteAttachment,
  getAttachmentContent,
  cleanupDraftAttachments,
  loadVisionImages,
  attachmentManifest,
  toMessageAttachments,
  mapAttachment
} = require('../utils/agent-attachments');
const { fetchUrlAsAttachment } = require('../utils/agent-fetch');

const router = express.Router();
const { requestMiddleware: quotaRequestMiddleware, quotaFetch } = require('../utils/quota-request-context');
router.use(quotaRequestMiddleware);

async function keyAttempts(provider) {
  const keyMode = String(provider?.key_mode || 'fixed').trim().toLowerCase();
  if (keyMode !== 'fixed') {
    let pluginKeyMode = null;
    try { pluginKeyMode = require('../utils/provider-extension-registry').getKeyMode(keyMode); } catch (_) { pluginKeyMode = null; }
    if (pluginKeyMode || keyMode === 'script') {
      try {
        const fresh = await require('../key-refresher').ensureFreshKey(provider);
        if (fresh) return [fresh];
      } catch (error) {
        Logger.warn(`[Agent] 动态密钥获取失败，回退固定 Key: ${error.message}`);
      }
    }
  }
  const order = buildKeyAttemptOrder(provider);
  if (order.length) return order;
  const key = getPrimaryApiKey(provider);
  return key ? [key] : [];
}

function redactError(text) {
  return String(text || '').replace(/\b(?:sk|key|tok)-[A-Za-z0-9_\-]{8,}\b/g, '[redacted]').slice(0, 500);
}

async function loadUsableModel(userId, modelId) {
  const result = await pool.query(
    `SELECT m.id, m.name, m.provider, m.enabled, m.series, m.alias,
            m.icon_url,
            p.name AS provider_name, p.base_url AS provider_base_url,
            COALESCE(m.output_kind, 'chat') AS output_kind,
            COALESCE(NULLIF(m.upstream_model_id, ''), m.id) AS upstream_model_id,
            m.model_multiplier, m.billing_mode, m.model_price, m.fixed_billing_unit,
            p.multiplier_rules
     FROM models m
     JOIN providers p ON p.id = m.provider AND p.enabled = TRUE
     JOIN team_models tm ON tm.model_id = m.id AND tm.enabled = TRUE
     JOIN user_teams ut ON ut.team_id = tm.team_id AND ut.user_id = $1
     WHERE m.id = $2 AND m.enabled = TRUE
     LIMIT 1`,
    [userId, modelId]
  );
  await attachModelSeriesIcons(pool, result.rows);
  const model = result.rows[0] || null;
  if (model) {
    const active = getActiveMultiplierRule({ multiplier_rules: model.multiplier_rules });
    model.provider_multiplier_factor = active ? active.factor : 1;
    delete model.multiplier_rules;
  }
  return model;
}

async function loadProvider(model) {
  const result = await pool.query('SELECT * FROM providers WHERE id = $1 AND enabled = TRUE', [model.provider]);
  let provider = result.rows[0];
  if (!provider) return null;
  if (provider.grp) {
    const group = await pool.query('SELECT * FROM providers WHERE grp = $1 AND enabled = TRUE', [provider.grp]);
    if (group.rows.length > 1) {
      let candidates = group.rows;
      candidates = await require('../utils/provider-routing').applyProviderSelect({
        candidates,
        providerId: provider.id,
        group: provider.grp,
      });
      provider = selectHealthyWeighted(candidates, `provider:${provider.grp}`) || provider;
    }
  }
  return provider;
}

function beginSse(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  return (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
}

function normalizeMessage(row) {
  let toolCalls = row.tool_calls;
  if (typeof toolCalls === 'string') {
    try { toolCalls = JSON.parse(toolCalls); } catch (_) { toolCalls = null; }
  }
  let attachments = row.attachments;
  if (typeof attachments === 'string') {
    try { attachments = JSON.parse(attachments); } catch (_) { attachments = null; }
  }
  return {
    role: row.role,
    content: row.content || '',
    tool_calls: Array.isArray(toolCalls) ? toolCalls : null,
    tool_call_id: row.tool_call_id || null,
    tool_name: row.tool_name || null,
    attachments: Array.isArray(attachments) ? attachments : null
  };
}

function parseAttachmentIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(Number).filter(Number.isInteger))].slice(0, 10);
}

async function attachImagesToLatestUser(messages, db, { userId, threadId }) {
  let target = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') { target = messages[index]; break; }
  }
  if (!target || !Array.isArray(target.attachments) || !target.attachments.length) return;
  const imageIds = target.attachments
    .filter(item => item.kind === 'image' && Number.isInteger(Number(item.id)))
    .map(item => Number(item.id));
  if (!imageIds.length) return;
  const images = await loadVisionImages(db, { userId, threadId, ids: imageIds });
  if (images.length) target.images = images;
}

async function saveThreadMessages(threadId, messages, transaction) {
  const client = transaction || await pool.connect();
  try {
    if (!transaction) await client.query('BEGIN');
    await client.query('SELECT id FROM agent_threads WHERE id=$1 FOR UPDATE', [threadId]);
    await client.query('DELETE FROM agent_messages WHERE thread_id = $1', [threadId]);
    for (const message of messages) {
      await client.query(
        `INSERT INTO agent_messages (thread_id, role, content, tool_calls, tool_call_id, tool_name, attachments)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb)`,
        [
          threadId,
          message.role,
          message.content || '',
          message.tool_calls ? JSON.stringify(message.tool_calls) : null,
          message.tool_call_id || null,
          message.tool_name || null,
          Array.isArray(message.attachments) && message.attachments.length
            ? JSON.stringify(message.attachments) : null
        ]
      );
    }
    await client.query('UPDATE agent_threads SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [threadId]);
    if (!transaction) await client.query('COMMIT');
  } catch (err) {
    if (!transaction) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (!transaction) client.release();
  }
}

async function callManageModel(model, messages) {
  if (model.id === 'test-model' || model.upstream_model_id === 'test-model') {
    return { ...replyAsTestModel(messages), usage: { prompt_tokens: 0, completion_tokens: 0 } };
  }
  const provider = await loadProvider(model);
  if (!provider) throw new Error('供应商未配置');
  const attempts = await keyAttempts(provider);
  if (!attempts.length) throw new Error('供应商 API Key 未配置');
  const agentFormat = String(provider.format || 'openai').toLowerCase();
  let agentPluginFormat = null;
  try { agentPluginFormat = agentFormat === 'openai' || agentFormat === 'anthropic' ? null : require('../utils/provider-extension-registry').getFormat(agentFormat); } catch (_) { agentPluginFormat = null; }
  if (!agentPluginFormat && ['gemini', 'google'].includes(agentFormat)) {
    const error = new Error('Agent 暂不支持 Gemini 供应商');
    error.code = 'unsupported_provider_format';
    throw error;
  }
  const format = provider.format === 'anthropic' ? 'anthropic' : 'openai';
  const url = agentPluginFormat
    ? (() => {
        const built = typeof agentPluginFormat.buildUrl === 'function' ? agentPluginFormat.buildUrl(provider, model.upstream_model_id, { stream: false }) : '';
        const raw = typeof built === 'string' ? built : (built?.url || '');
        if (!raw) return '';
        return /^https?:\/\//i.test(raw) ? raw : upstreamUrl(provider.base_url, raw.startsWith('/') ? raw : '/' + raw);
      })()
    : upstreamUrl(provider.base_url, format === 'anthropic' ? '/messages' : '/chat/completions');
  const urlCheck = await validateUrl(url, { allowPrivate: false });
  if (!urlCheck.ok) throw new Error(`供应商 URL 校验失败: ${urlCheck.error}`);
  const body = agentPluginFormat
    ? (typeof agentPluginFormat.encodeRequest === 'function'
        ? agentPluginFormat.encodeRequest({
            model: model.upstream_model_id,
            messages: toOpenAiMessages(messages, systemPrompt()),
            tools: openAiTools(),
            maxTokens: 8192,
            stream: false,
          }, { stream: false, provider })
        : { model: model.upstream_model_id, messages: toOpenAiMessages(messages, systemPrompt()) })
    : (format === 'anthropic'
      ? {
        model: model.upstream_model_id,
        max_tokens: 8192,
        system: systemPrompt(),
        tools: anthropicTools(),
        messages: toAnthropicMessages(messages)
      }
      : {
        model: model.upstream_model_id,
        temperature: 0.2,
        messages: toOpenAiMessages(messages, systemPrompt()),
        tools: openAiTools()
      });
  let lastStatus = 502;
  let lastText = '上游请求失败';
  for (let i = 0; i < attempts.length; i += 1) {
    let headers = format === 'anthropic'
      ? { 'Content-Type': 'application/json', 'x-api-key': attempts[i], 'anthropic-version': '2023-06-01' }
      : { 'Content-Type': 'application/json', Authorization: `Bearer ${attempts[i]}` };
    if (agentPluginFormat) {
      headers = { 'Content-Type': 'application/json' };
      if (typeof agentPluginFormat.authHeaders === 'function') {
        const auth = agentPluginFormat.authHeaders({ ...provider, api_key: attempts[i] });
        if (auth && typeof auth === 'object' && !Array.isArray(auth)) Object.assign(headers, auth);
        else headers.Authorization = `Bearer ${attempts[i]}`;
      } else headers.Authorization = `Bearer ${attempts[i]}`;
    }
    let requestUrl = urlCheck.url.toString();
    let requestBodyText = JSON.stringify(body);
    if (typeof gatewayPluginPipeline !== 'undefined' && gatewayPluginPipeline && typeof pluginHooks !== 'undefined' && pluginHooks && typeof pluginHooks.hasSubscribers === 'function' && pluginHooks.hasSubscribers('gateway:beforeUpstream')) {
      const originalPayload = { url: requestUrl, headers: { ...headers }, bodyText: requestBodyText, model: body.model, provider: provider?.id || null, providerId: provider?.id || null };
      try {
        const out = await pluginHooks.applyBeforeUpstream(originalPayload, {
          provider: { id: provider.id, name: provider.name, format: provider.format || format },
          model: body.model, requestType: 'agent'
        }, { authorizedModel: body.model, authorizedProviderId: provider?.id || null });
        if (out?.changed && out.override) {
          requestUrl = out.override.url || requestUrl;
          headers = out.override.headers || headers;
          requestBodyText = out.override.bodyText ?? requestBodyText;
        }
      } catch (hookErr) {
        if (hookErr?.code && String(hookErr.code).startsWith('plugin_')) throw hookErr;
        Logger.warn(`[Agent beforeUpstream] 钩子失败: ${hookErr.message}`);
      }
    }
    const response = await quotaFetch(requestUrl, {
      quotaProvider: provider,
      quotaKey: attempts[i],
      quotaModel: model,
      method: 'POST',
      headers,
      body: requestBodyText,
      signal: AbortSignal.timeout(60000),
      redirect: 'manual'
    });
    if (response.ok) {
      let json = await response.json();
      if (typeof gatewayPluginPipeline !== 'undefined' && gatewayPluginPipeline && typeof pluginHooks !== 'undefined' && pluginHooks && typeof pluginHooks.hasSubscribers === 'function' && pluginHooks.hasSubscribers('gateway:upstreamResponse') && typeof pluginHooks.applyUpstreamResponse === 'function') {
        const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: json }, {
          provider: { id: provider.id, name: provider.name }, model: body.model, requestType: 'agent'
        });
        if (rewritten !== undefined && rewritten !== null) json = rewritten;
      }
      const identity = createModelIdentity(null, body.model);
      identity.observe(json);
      identity.finish();
      if (agentPluginFormat && typeof agentPluginFormat.decodeResponse === 'function') {
        try {
          const decoded = agentPluginFormat.decodeResponse(json, { provider }) || {};
          const content = typeof decoded.content === 'string' ? decoded.content
            : (decoded.choices?.[0]?.message?.content ?? '');
          const decodedUsage = decoded.usage && typeof decoded.usage === 'object' ? decoded.usage : {};
          const usageFormat = decodedUsage.cache_read_input_tokens != null || decodedUsage.cache_creation_input_tokens != null
            ? 'anthropic' : format;
          const usage = extractUsage({ usage: {
            ...decodedUsage,
            ...(decodedUsage.prompt_tokens ?? decodedUsage.input_tokens ?? decodedUsage.promptTokens) != null
              ? { prompt_tokens: decodedUsage.prompt_tokens ?? decodedUsage.input_tokens ?? decodedUsage.promptTokens } : {},
            ...(decodedUsage.completion_tokens ?? decodedUsage.output_tokens ?? decodedUsage.completionTokens) != null
              ? { completion_tokens: decodedUsage.completion_tokens ?? decodedUsage.output_tokens ?? decodedUsage.completionTokens } : {},
          } }, usageFormat);
          return {
            content: typeof content === 'string' ? content : '',
            tool_calls: Array.isArray(decoded.tool_calls) ? decoded.tool_calls : null,
            usage,
            quotaAttempt: response.quotaAttempt,
            identity: identity.snapshot(),
          };
        } catch (decodeError) {
          Logger.warn(`[Agent] 插件格式响应解析失败: ${decodeError.message}`);
        }
      }
      return { ...parseModelResponse(format, json), usage: extractUsage(json, format), quotaAttempt: response.quotaAttempt, identity: identity.snapshot() };
    }
    lastStatus = response.status;
    lastText = await response.text().catch(() => '');
    if (i < attempts.length - 1 && (lastStatus === 429 || lastStatus >= 500 || lastStatus === 401 || lastStatus === 403)) continue;
    break;
  }
  throw new Error(redactError(lastText) || `上游返回 ${lastStatus}`);
}

async function continueManage(req, res, { thread, messages, model, claim }) {
  if (typeof gatewayPluginPipeline !== 'undefined' && gatewayPluginPipeline && typeof pluginHooks !== 'undefined' && pluginHooks && typeof pluginHooks.hasSubscribers === 'function' && pluginHooks.hasSubscribers('gateway:requestReceived')) {
    const received = await gatewayPluginPipeline.applyGatewayRequestReceived(req, { requestType: 'agent', model: model?.id || null });
    if (received.handled) {
      if (!res.headersSent) return res.status(received.status || 200).json(received.body ?? {});
      return;
    }
  }
  const send = beginSse(res);
  send({ type: 'run.started', payload: { thread_id: thread.id } });
  const usages = [];
  const identities = [];
  try {
    const edition = await loadPersistedEdition(pool);
    const toolContext = {
      edition: edition || 'personal',
      userId: req.authUser.id,
      threadId: thread.id
    };
    await attachImagesToLatestUser(messages, pool, toolContext);
    const imageBlocks = messages.flatMap(message => (message.images || []).map(image => ({
      type: 'image_url',
      image_url: { url: `data:${image.mime};base64,` }
    })));
    const requestBody = imageBlocks.length ? { messages: [{ role: 'user', content: imageBlocks }] } : null;
    const result = await runManageLoop({
      messages,
      modelCaller: async (current) => {
        const reply = await callManageModel(model, current);
        usages.push({ ...(reply.usage || {}), quotaAttempt: reply.quotaAttempt });
        identities.push(reply.identity || null);
        return reply;
      },
      onEvent: async (event) => { send(event); },
      validateWrite: (name, args) => validateToolCall(pool, { name, arguments: args }, toolContext),
      executeRead: (name, args, extra) => executeTool(pool, { name, arguments: args }, { ...toolContext, round: extra?.round })
    });
    if (result.status === 'waiting_approval') {
      try {
        result.approval.preview = await buildApprovalPreview(pool, {
          toolName: result.approval.tool_name,
          args: result.approval.arguments,
          userId: req.authUser.id,
          threadId: thread.id
        });
      } catch (previewError) {
        logAgentError('approval preview', previewError);
        result.approval.preview = null;
      }
    }
    let approvalId;
    const persist = async client => {
      await saveThreadMessages(thread.id, result.messages, client);
      if (result.status === 'waiting_approval') {
        const approval = result.approval;
        const saved = await client.query(
          `INSERT INTO agent_approvals (thread_id, user_id, tool_call_id, tool_name, arguments, status, preview)
           VALUES ($1, $2, $3, $4, $5::jsonb, 'pending', $6::jsonb) RETURNING id`,
          [
            thread.id,
            req.authUser.id,
            approval.tool_call_id,
            approval.tool_name,
            JSON.stringify(approval.arguments || {}),
            approval.preview ? JSON.stringify(approval.preview) : null
          ]
        );
        approvalId = saved.rows[0].id;
      }
    };
    if (usages.length) {
      await recordAgentUsage({
        userId: req.authUser.id, modelConfig: model, requestType: 'agent_manage',
        attempts: usages.map(usage => usage.quotaAttempt).filter(Boolean),
        promptTokens: usages.reduce((sum, item) => sum + Number(item.prompt_tokens || 0), 0),
        completionTokens: usages.reduce((sum, item) => sum + Number(item.completion_tokens || 0), 0),
        cachedTokens: usages.reduce((sum, item) => sum + Number(item.cached_tokens || item.cachedTokens || 0), 0),
        imageTokens: usages.reduce((sum, item) => sum + Number(item.image_tokens || 0), 0),
        requestBody,
        req, persist, transactionClient: claim?.client,
        identity: {
          requested_model: normalizeModel(req.body?.model),
          resolved_model: identities.every(item => item?.resolved_model === identities[0]?.resolved_model) ? identities[0]?.resolved_model : null,
          response_model: identities.every(item => item?.response_model && item.response_model === identities[0]?.response_model) ? identities[0]?.response_model : null
        }
      });
    } else {
      const client = claim?.client || await pool.connect();
      try {
        await client.query('BEGIN');
        await persist(client);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      finally { if (!claim?.client) client.release(); }
    }
    // Completion and approval events follow the atomic history/billing commit.
    if (result.status === 'waiting_approval') {
      send({ type: 'approval.required', payload: {
        id: result.approval.tool_call_id,
        name: result.approval.tool_name,
        arguments: result.approval.arguments,
        approval_id: approvalId,
        preview: result.approval.preview || null
      } });
    } else if (result.status === 'failed') {
      send({ type: 'run.failed', payload: { error: result.error || '管理对话失败' } });
    } else {
      send({ type: 'run.completed', payload: { content: result.content || '' } });
    }
  } catch (err) {
    logAgentError('manage', err);
    if (!res.writableEnded) send({ type: 'run.failed', payload: { error: redactError(err.message) } });
  } finally {
    if (!res.writableEnded) res.end();
  }
}

router.post('/images', requireAuth, async (req, res) => {
  try {
    let prompt = String(req.body?.prompt || '').trim();
    if (!prompt || prompt.length > 4000) return res.status(400).json({ error: '请填写 4000 字以内的提示词' });
    const sizeCheck = assertImageSize(req.body?.size);
    if (!sizeCheck.ok) return res.status(sizeCheck.status).json({ error: sizeCheck.error });
    const balance = await assertHasBalance(req.authUser.id);
    if (!balance.ok) return res.status(balance.status).json({ error: balance.error });
    const model = await loadUsableModel(req.authUser.id, req.body?.model);
    const modelCheck = assertImageModel(model);
    if (!modelCheck.ok) return res.status(modelCheck.status).json({ error: modelCheck.error });
    const received = await gatewayPluginPipeline.applyGatewayRequestReceived(req, { requestType: 'image', model: model?.id || null });
    if (received.handled) return res.status(received.status || 200).json(received.body ?? {});
    prompt = String(req.body?.prompt || prompt).trim();
    if (!prompt || prompt.length > 4000) return res.status(400).json({ error: '请填写 4000 字以内的提示词' });

    let bytes = TEST_IMAGE_PNG;
    let mime = 'image/png';
    let usage = null;
    const identity = createModelIdentity(req.body?.model, isTestImageModel(model) ? null : model.upstream_model_id);
    if (!isTestImageModel(model)) {
      const provider = await loadProvider(model);
      if (!provider) return res.status(500).json({ error: '供应商未配置' });
      const attempts = keyAttempts(provider);
      if (!attempts.length) return res.status(500).json({ error: '供应商 API Key 未配置' });
      const baseUrl = upstreamUrl(provider.base_url, '/images/generations');
      const initialHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${attempts[0]}` };
      const initialBody = {
        model: model.upstream_model_id,
        prompt,
        size: sizeCheck.size,
        n: 1,
        response_format: 'b64_json'
      };
      const prepared = await gatewayPluginPipeline.applyGatewayBeforeUpstreamJson({
        url: baseUrl,
        headers: initialHeaders,
        body: initialBody,
        model: model.upstream_model_id,
        provider,
        requestType: 'image',
      });
      const urlCheck = await validateUrl(prepared.url, { allowPrivate: false });
      if (!urlCheck.ok) return res.status(400).json({ error: `供应商 URL 校验失败: ${urlCheck.error}` });
      let lastStatus = 502;
      let lastText = '上游请求失败';
      let payload = null;
      for (let i = 0; i < attempts.length; i += 1) {
        const attemptHeaders = i === 0 ? prepared.headers : { ...prepared.headers, Authorization: `Bearer ${attempts[i]}` };
        const response = await quotaFetch(urlCheck.url.toString(), {
          quotaProvider: provider,
          quotaKey: attempts[i],
          quotaModel: model,
          method: 'POST',
          headers: attemptHeaders,
          body: prepared.changed ? prepared.bodyText : JSON.stringify(initialBody),
          signal: AbortSignal.timeout(60000),
          redirect: 'manual'
        });
        if (response.ok) {
          payload = await response.json();
          payload = await gatewayPluginPipeline.applyGatewayUpstreamResponse({
            status: response.status,
            body: payload,
            provider,
            model: model.upstream_model_id,
            requestType: 'image',
          });
          identity.observe(payload);
          identity.finish();
          break;
        }
        lastStatus = response.status;
        lastText = await response.text().catch(() => '');
        if (i < attempts.length - 1 && (lastStatus === 429 || lastStatus >= 500 || lastStatus === 401 || lastStatus === 403)) continue;
        return res.status(lastStatus).json({ error: redactError(lastText) || `上游返回 ${lastStatus}` });
      }
      const decoded = decodeImagePayload(payload);
      if (!decoded.ok) return res.status(decoded.status).json({ error: decoded.error });
      bytes = decoded.bytes;
      mime = decoded.mime || sniffMime(bytes);
      usage = payload?.usage || null;
    }
    let saved;
    const tokens = imageUsageTokens(usage);
    await recordAgentUsage({
      userId: req.authUser.id, modelConfig: model, requestType: 'imagine',
      promptTokens: tokens.promptTokens, completionTokens: tokens.completionTokens,
      cachedTokens: tokens.cachedTokens || 0,
      imageTokens: tokens.imageTokens,
      requestBody: { prompt, size: sizeCheck.size, n: 1 },
      identity: identity.snapshot(), req,
      persist: async client => {
        saved = await insertImage(client, { userId: req.authUser.id, modelId: model.id,
          prompt, size: sizeCheck.size, mime, bytes });
        if (!saved.ok) throw new Error(saved.error);
      }
    });
    res.json({
      id: saved.id,
      model_id: model.id,
      prompt,
      size: sizeCheck.size,
      mime,
      created_at: saved.created_at,
      url: `/api/agent/images/${saved.id}/content`
    });
  } catch (err) {
    logAgentError('images', err);
    if (err.billingFailure) return res.status(err.status || 500).json({ error: err.message });
    res.status(500).json({ error: '生成图片失败' });
  }
});

router.get('/images', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, model_id, prompt, size, mime, created_at
       FROM agent_images WHERE user_id = $1
       ORDER BY created_at DESC LIMIT 50`,
      [req.authUser.id]
    );
    res.json(result.rows.map(row => ({ ...row, url: `/api/agent/images/${row.id}/content` })));
  } catch (err) {
    logAgentError('images.list', err);
    res.status(500).json({ error: '读取图片历史失败' });
  }
});

router.get('/images/:id/content', requireAuth, async (req, res) => {
  try {
    const row = await getImageContent(pool, req.params.id, req.authUser.id);
    if (!row) return res.status(404).json({ error: '图片不存在' });
    res.setHeader('Content-Type', row.mime || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.bytes);
  } catch (err) {
    logAgentError('images.content', err);
    res.status(500).json({ error: '读取图片失败' });
  }
});

router.post('/manage/attachments', requireAuth, requireAdmin, async (req, res) => {
  try {
    const upload = await readAgentUploads(req);
    let threadId = null;
    if (upload.threadId !== undefined && upload.threadId !== null && String(upload.threadId).trim() !== '') {
      threadId = Number(upload.threadId);
      if (!Number.isInteger(threadId) || threadId <= 0) {
        return res.status(400).json({ error: '无效的 thread_id', code: 'invalid_thread_id' });
      }
      const thread = await pool.query(
        "SELECT id FROM agent_threads WHERE id = $1 AND user_id = $2 AND mode = 'manage'",
        [threadId, req.authUser.id]
      );
      if (!thread.rows[0]) return res.status(404).json({ error: '对话不存在', code: 'thread_not_found' });
    }
    const result = await processUploads(pool, {
      files: upload.files,
      userId: req.authUser.id,
      threadId
    });
    res.json(result);
  } catch (err) {
    logAgentError('attachments.upload', err);
    res.status(err.status || 500).json({ error: err.message || '上传附件失败', code: err.code || undefined });
  }
});

router.post('/manage/attachments/url', requireAuth, requireAdmin, async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim();
    if (!url) return res.status(400).json({ error: '请输入链接', code: 'url_required' });
    let threadId = null;
    if (req.body?.thread_id !== undefined && req.body?.thread_id !== null && String(req.body.thread_id).trim() !== '') {
      threadId = Number(req.body.thread_id);
      if (!Number.isInteger(threadId) || threadId <= 0) {
        return res.status(400).json({ error: '无效的 thread_id', code: 'invalid_thread_id' });
      }
      const thread = await pool.query(
        "SELECT id FROM agent_threads WHERE id = $1 AND user_id = $2 AND mode = 'manage'",
        [threadId, req.authUser.id]
      );
      if (!thread.rows[0]) return res.status(404).json({ error: '对话不存在', code: 'thread_not_found' });
    }
    const fetched = await fetchUrlAsAttachment(pool, {
      url,
      userId: req.authUser.id,
      threadId,
      maxChars: 6000
    });
    const row = await pool.query(
      'SELECT * FROM agent_attachments WHERE id = $1 AND user_id = $2',
      [fetched.attachment_id, req.authUser.id]
    );
    res.json({ attachment: row.rows[0] ? mapAttachment(row.rows[0]) : null, preview: fetched });
  } catch (err) {
    logAgentError('attachments.url', err);
    res.status(err.status || 500).json({ error: err.message || '抓取链接失败', code: err.code || undefined });
  }
});

router.delete('/manage/attachments/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const threadId = Number(req.query?.thread_id) || null;
    const deleted = await deleteAttachment(pool, {
      id: Number(req.params.id),
      userId: req.authUser.id,
      threadId
    });
    if (!deleted) return res.status(404).json({ error: '附件不存在或已绑定其他对话', code: 'attachment_not_found' });
    res.json({ success: true });
  } catch (err) {
    logAgentError('attachments.delete', err);
    res.status(500).json({ error: '删除附件失败' });
  }
});

router.get('/manage/attachments/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const result = await pool.query(
      'SELECT * FROM agent_attachments WHERE id = $1 AND user_id = $2',
      [id, req.authUser.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: '附件不存在', code: 'attachment_not_found' });
    res.json(mapAttachment(result.rows[0]));
  } catch (err) {
    logAgentError('attachments.get', err);
    res.status(500).json({ error: '读取附件失败' });
  }
});

router.get('/manage/attachments/:id/content', requireAuth, requireAdmin, async (req, res) => {
  try {
    const row = await getAttachmentContent(pool, {
      id: Number(req.params.id),
      userId: req.authUser.id
    });
    if (!row) return res.status(404).json({ error: '附件不存在', code: 'attachment_not_found' });
    res.setHeader('Content-Type', row.mime || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.send(row.bytes);
  } catch (err) {
    logAgentError('attachments.content', err);
    res.status(500).json({ error: '读取附件失败' });
  }
});

router.get('/manage/threads', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, title, model_id, created_at, updated_at
       FROM agent_threads WHERE user_id = $1 AND mode = 'manage'
       ORDER BY updated_at DESC LIMIT 50`,
      [req.authUser.id]
    );
    res.json(result.rows);
  } catch (err) {
    logAgentError('threads', err);
    res.status(500).json({ error: '读取管理对话失败' });
  }
});

router.get('/manage/threads/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const threadId = req.params.id;
    const userId = req.authUser.id;
    const result = await withReadSnapshot(pool, async client => {
      const { rows: [thread] } = await client.query(
        `SELECT id, title, model_id, created_at, updated_at
         FROM agent_threads WHERE id = $1 AND user_id = $2 AND mode = 'manage'`,
        [threadId, userId]
      );
      if (!thread) return null;
      const { rows: messages } = await client.query(
        `SELECT role, content, tool_calls, tool_call_id, tool_name, attachments
         FROM agent_messages WHERE thread_id = $1 ORDER BY id`,
        [threadId]
      );
      const { rows: [approval] } = await client.query(
        `SELECT id, tool_call_id, tool_name, arguments, status, preview
         FROM agent_approvals
         WHERE thread_id = $1 AND user_id = $2 AND status = 'pending'
         ORDER BY id DESC LIMIT 1`,
        [threadId, userId]
      );
      const attachments = await listThreadAttachments(client, { userId, threadId: Number(threadId) });
      return { thread, messages, approval, attachments };
    });
    if (!result) return res.status(404).json({ error: '对话不存在' });
    const { thread, messages, approval, attachments } = result;
    res.json({
      ...thread,
      messages: messages.map(normalizeMessage),
      approval: approval || null,
      attachments
    });
  } catch (err) {
    logAgentError('thread', err);
    res.status(500).json({ error: '读取管理对话失败' });
  }
});

router.post('/manage/runs', requireAuth, requireAdmin, async (req, res) => {
  let claim;
  try {
    const text = String(req.body?.text || '').trim();
    const attachmentIds = parseAttachmentIds(req.body?.attachment_ids);
    if (!text && !attachmentIds.length) return res.status(400).json({ error: '请输入内容或添加附件' });
    const balance = await assertHasBalance(req.authUser.id);
    if (!balance.ok) return res.status(balance.status).json({ error: balance.error });
    const model = await loadUsableModel(req.authUser.id, req.body?.model);
    if (!model) return res.status(404).json({ error: '模型不存在或已禁用' });
    if (model.output_kind === 'image') return res.status(400).json({ error: '请选择对话模型' });

    await cleanupDraftAttachments(pool, req.authUser.id);
    let threadId = Number(req.body?.thread_id) || null;
    let messages = [];
    if (threadId) {
      const existing = await pool.query(
        `SELECT id, title FROM agent_threads WHERE id = $1 AND user_id = $2 AND mode = 'manage'`,
        [threadId, req.authUser.id]
      );
      if (!existing.rows[0]) return res.status(404).json({ error: '对话不存在' });
      claim = await claimThread(pool, threadId, req.authUser.id);
      if (!claim) return res.status(409).json({ error: '对话正在处理中，请稍后重试' });
      const pending = await pool.query(
        `SELECT id FROM agent_approvals WHERE thread_id = $1 AND status = 'pending'`,
        [threadId]
      );
      if (pending.rows.length) return res.status(409).json({ error: '请先处理待审批的工具调用' });
      const stored = await pool.query(
        `SELECT role, content, tool_calls, tool_call_id, tool_name, attachments
         FROM agent_messages WHERE thread_id = $1 ORDER BY id`,
        [threadId]
      );
      messages = stored.rows.map(normalizeMessage);
    } else {
      const title = (text || '新对话').slice(0, 40);
      const created = await pool.query(
        `INSERT INTO agent_threads (user_id, mode, title, model_id)
         VALUES ($1, 'manage', $2, $3) RETURNING id`,
        [req.authUser.id, title, model.id]
      );
      threadId = created.rows[0].id;
      claim = await claimThread(pool, threadId, req.authUser.id);
      if (!claim) return res.status(409).json({ error: '对话正在处理中，请稍后重试' });
    }
    const attachments = attachmentIds.length
      ? await bindAttachments(pool, { userId: req.authUser.id, threadId, ids: attachmentIds })
      : [];
    const manifest = attachmentManifest(attachments);
    const content = [text, manifest].filter(Boolean).join('\n\n');
    messages.push({
      role: 'user',
      content,
      tool_calls: null,
      tool_call_id: null,
      tool_name: null,
      attachments: toMessageAttachments(attachments)
    });
    await continueManage(req, res, { thread: { id: threadId }, messages, model, claim });
  } catch (err) {
    logAgentError('runs', err);
    if (!res.headersSent) {
      const status = err.status || (err.code === 'attachment_unavailable' ? 409 : 500);
      res.status(status).json({ error: err.message || '管理对话失败', code: err.code || undefined });
    } else if (!res.writableEnded) res.end();
  } finally {
    if (claim) try { await claim.release(); } catch (error) { logAgentError('thread claim cleanup', error); }
  }
});

router.post('/manage/approvals/:id', requireAuth, requireAdmin, async (req, res) => {
  let claim;
  let committedApproval;
  try {
    const decision = req.body?.decision === 'allow' ? 'allow' : (req.body?.decision === 'deny' ? 'deny' : '');
    if (!decision) return res.status(400).json({ error: '无效决定' });
    const approvalResult = await pool.query(
      `SELECT a.id, a.thread_id, a.tool_call_id, a.tool_name, a.arguments, t.model_id
       FROM agent_approvals a
       JOIN agent_threads t ON t.id = a.thread_id AND t.user_id = a.user_id
       WHERE a.id = $1 AND a.user_id = $2 AND a.status = 'pending'`,
      [req.params.id, req.authUser.id]
    );
    const approval = approvalResult.rows[0];
    if (!approval) return res.status(404).json({ error: '审批不存在或已处理' });
    const model = await loadUsableModel(req.authUser.id, approval.model_id);
    if (!model) return res.status(404).json({ error: '模型不存在或已禁用' });
    claim = await claimThread(pool, approval.thread_id, req.authUser.id);
    if (!claim) return res.status(409).json({ error: '对话正在处理中，请稍后重试' });
    const edition = await loadPersistedEdition(pool);
    const applied = await decideApproval(pool, { threadId: approval.thread_id,
      approvalId: approval.id, userId: req.authUser.id, decision, edition: edition || 'personal', transactionClient: claim.client },
    (db, call, contextDecision, ctx) => resolveToolDecision(db, call, contextDecision, ctx).then(redactSecrets));
    if (!applied) return res.status(404).json({ error: '审批不存在或已处理' });
    committedApproval = { id: approval.id, status: decision === 'allow' ? 'approved' : 'denied' };
    const output = applied.output;
    if (decision === 'allow' && approval.tool_name === 'set_provider_enabled' && output && !output.error && output.enabled) {
      try {
        const provider = await pool.query('SELECT billing_rates_url FROM providers WHERE id=$1 AND enabled=TRUE', [output.id]);
        if (provider.rows[0]?.billing_rates_url) {
          await require('../utils/automatic-billing-rates').refreshConfiguredPriceSources(pool, { providerId: output.id });
        }
      } catch (refreshError) {
        logAgentError('provider price refresh after approval', refreshError);
      }
    }
    if (decision === 'allow' && output && !output.error) {
      const isMultiplierBatch = approval.tool_name === 'batch_set_model_multipliers';
      const action = isMultiplierBatch ? ACTIONS.ADMIN_MODEL_BATCH
        : (approval.tool_name === 'set_provider_enabled' ? ACTIONS.ADMIN_PROVIDER_TOGGLE : ACTIONS.ADMIN_MODEL_UPDATE);
      const details = isMultiplierBatch
        ? {
          updated: output.updated,
          unchanged: output.unchanged,
          changes: Array.isArray(output.changes) ? output.changes.slice(0, 200) : [],
          basis: redactSecrets(approval.arguments?.basis),
          currency: redactSecrets(approval.arguments?.currency),
          fx_rate: approval.arguments?.fx_rate,
          markup: approval.arguments?.markup
        }
        : redactSecrets(approval.arguments);
      try { await logAction({
        userId: req.authUser.id,
        username: req.authUser.username,
        isAdmin: true,
        action,
        resourceType: approval.tool_name === 'set_provider_enabled' ? 'provider' : 'model',
        resourceId: isMultiplierBatch ? null : (output.id || null),
        description: isMultiplierBatch
          ? `Blora Agent 批量调整 ${output.updated} 个模型倍率`
          : `Blora Agent ${approval.tool_name}`,
        details,
        ip: req.ip,
        userAgent: req.get('user-agent')
      }); } catch (error) { logAgentError('audit after committed approval', error); }
    }
    const stored = await pool.query(
      `SELECT role, content, tool_calls, tool_call_id, tool_name, attachments
       FROM agent_messages WHERE thread_id=$1 ORDER BY id`, [approval.thread_id]);
    const messages = stored.rows.map(normalizeMessage);
    await continueManage(req, res, { thread: { id: approval.thread_id }, messages, model, claim });
  } catch (err) {
    logAgentError('approval', err);
    if (committedApproval && !res.headersSent) {
      return res.status(503).json({ error: '审批已处理，后续对话暂不可用，请刷新查看审批结果',
        approval_applied: true, approval_id: committedApproval.id, status: committedApproval.status });
    }
    const conflictCodes = new Set(['stale_multiplier', 'model_not_found', 'unmatched_models']);
    if (!res.headersSent && conflictCodes.has(err.code)) {
      return res.status(409).json({ error: err.message, code: err.code, details: err.details || null });
    }
    if (!res.headersSent && err.code) {
      return res.status(400).json({ error: err.message, code: err.code, details: err.details || null });
    }
    if (!res.headersSent) res.status(500).json({ error: '处理审批失败' });
    else if (!res.writableEnded) res.end();
  } finally {
    if (claim) try { await claim.release(); } catch (error) { logAgentError('thread claim cleanup', error); }
  }
});

// 用户主动分享的工具失败会话或完整会话报告。
// 只在用户明确同意后写入；完整会话报告保留全部消息、思考、工具参数与输出。
const REPORT_ROLES = new Set(['user', 'assistant', 'tool', 'system', 'reasoning', 'recap']);
function normalizeReportString(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try { return JSON.stringify(value); } catch (_) { return String(value); }
  }
  return String(value);
}
function normalizeReportTranscriptEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const role = String(entry.role || '').slice(0, 32);
  if (!REPORT_ROLES.has(role)) return null;
  const item = { role, content: normalizeReportString(entry.content) };
  if (entry.reasoning != null) item.reasoning = normalizeReportString(entry.reasoning);
  if (entry.tool_name) item.tool_name = String(entry.tool_name).slice(0, 200);
  if (entry.tool_call_id) item.tool_call_id = String(entry.tool_call_id).slice(0, 200);
  if (entry.tool_calls && typeof entry.tool_calls === 'object') {
    item.tool_calls = {
      status: String(entry.tool_calls.status || '').slice(0, 32),
      arguments: normalizeReportString(entry.tool_calls.arguments),
      error: normalizeReportString(entry.tool_calls.error)
    };
    if (entry.tool_calls.name) item.tool_calls.name = String(entry.tool_calls.name).slice(0, 200);
  }
  if (Array.isArray(entry.attachments) && entry.attachments.length) {
    item.attachments = entry.attachments.slice(0, 20).map(attachment => ({
      id: attachment?.id ?? null,
      kind: String(attachment?.kind || '').slice(0, 32),
      filename: String(attachment?.filename || attachment?.name || '').slice(0, 255),
      mime: String(attachment?.mime || '').slice(0, 128),
      byte_size: Number(attachment?.byte_size ?? attachment?.bytes ?? 0) || 0
    }));
  }
  if (entry.connector_sequence != null && Number.isFinite(Number(entry.connector_sequence))) {
    item.connector_sequence = Number(entry.connector_sequence);
  }
  if (entry.created_at) item.created_at = String(entry.created_at);
  return item;
}

function parseJsonColumn(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch (_) { return fallback; }
  }
  return value;
}

function storedRowsToTranscript(rows, source) {
  return rows.map(row => {
    if (source === 'cloud') {
      const meta = parseJsonColumn(row.meta, null);
      return normalizeReportTranscriptEntry({
        role: row.role,
        content: row.content,
        reasoning: row.reasoning,
        attachments: meta && typeof meta === 'object' && Array.isArray(meta.attachments) ? meta.attachments : null,
      });
    }
    return normalizeReportTranscriptEntry({
      role: row.role,
      content: row.content,
      reasoning: row.reasoning,
      tool_calls: parseJsonColumn(row.tool_calls, null),
      tool_call_id: row.tool_call_id,
      tool_name: row.tool_name,
      attachments: parseJsonColumn(row.attachments, null),
      connector_sequence: row.connector_sequence,
      created_at: row.created_at,
    });
  }).filter(Boolean);
}

router.post('/error-reports', requireAuth, async (req, res) => {
  try {
    const reportType = String(req.body?.report_type || 'tool_error') === 'conversation'
      ? 'conversation'
      : 'tool_error';
    const source = ['local', 'manage', 'cloud'].includes(String(req.body?.source || ''))
      ? String(req.body.source)
      : '';
    const targetId = Number.isInteger(req.body?.id) && req.body.id > 0 ? req.body.id : null;
    let transcript = [];
    let threadId = null;
    let conversationId = null;
    const metadata = {};
    let errorMessage = String(req.body?.error_message || '').slice(0, 8000);

    if (reportType === 'conversation' && source && targetId) {
      const context = req.body?.context && typeof req.body.context === 'object' && !Array.isArray(req.body.context)
        ? req.body.context : {};
      if (source === 'cloud') {
        const owned = await pool.query(
          'SELECT id, title, model, system_prompt, temperature, max_tokens FROM conversations WHERE id = $1 AND user_id = $2',
          [targetId, req.authUser.id]
        );
        if (!owned.rows.length) return res.status(404).json({ error: '会话不存在或无权访问' });
        conversationId = owned.rows[0].id;
        const messages = await pool.query(
          'SELECT role, content, reasoning, meta FROM conversation_messages WHERE conversation_id = $1 ORDER BY id ASC',
          [conversationId]
        );
        transcript = storedRowsToTranscript(messages.rows, 'cloud');
        Object.assign(metadata, {
          source: 'cloud',
          title: owned.rows[0].title || '',
          model: context.model || owned.rows[0].model || '',
          system_prompt: owned.rows[0].system_prompt || '',
          temperature: owned.rows[0].temperature,
          max_tokens: owned.rows[0].max_tokens,
        });
      } else {
        const owned = await pool.query(
          'SELECT id, title, model_id, permission_mode, mode FROM agent_threads WHERE id = $1 AND user_id = $2',
          [targetId, req.authUser.id]
        );
        if (!owned.rows.length) return res.status(404).json({ error: '会话不存在或无权访问' });
        threadId = owned.rows[0].id;
        const messages = await pool.query(
          `SELECT role, content, tool_calls, attachments, tool_call_id, tool_name, connector_sequence, created_at
             FROM agent_messages WHERE thread_id = $1 ORDER BY id ASC`,
          [threadId]
        );
        transcript = storedRowsToTranscript(messages.rows, source);
        Object.assign(metadata, {
          source,
          title: owned.rows[0].title || '',
          model: context.model || owned.rows[0].model_id || '',
          permission_mode: context.permissionMode || owned.rows[0].permission_mode || '',
          mode: owned.rows[0].mode || '',
        });
        if (context.agentMode) metadata.agentMode = String(context.agentMode).slice(0, 64);
        if (context.workspaceId) metadata.workspaceId = String(context.workspaceId).slice(0, 128);
        if (context.connectorId) metadata.connectorId = String(context.connectorId).slice(0, 128);
      }
      if (!errorMessage) errorMessage = '用户请求查看完整会话报告';
    } else {
      const raw = Array.isArray(req.body?.transcript) ? req.body.transcript : [];
      transcript = raw.map(normalizeReportTranscriptEntry).filter(Boolean);
      threadId = Number.isInteger(req.body?.thread_id) && req.body.thread_id > 0 ? req.body.thread_id : null;
      conversationId = Number.isInteger(req.body?.conversation_id) && req.body.conversation_id > 0
        ? req.body.conversation_id
        : null;
      if (threadId) {
        const owned = await pool.query(
          'SELECT id FROM agent_threads WHERE id = $1 AND user_id = $2',
          [threadId, req.authUser.id]
        );
        if (!owned.rows.length) threadId = null;
      }
      if (conversationId) {
        const owned = await pool.query(
          'SELECT id FROM conversations WHERE id = $1 AND user_id = $2',
          [conversationId, req.authUser.id]
        );
        if (!owned.rows.length) conversationId = null;
      }
      if (reportType === 'conversation' && !threadId && !conversationId) {
        return res.status(404).json({ error: '会话不存在或无权访问' });
      }
      const metaInput = req.body?.metadata && typeof req.body.metadata === 'object'
        && !Array.isArray(req.body.metadata) ? req.body.metadata : {};
      Object.assign(metadata, {
        source: String(metaInput.source || (conversationId ? 'cloud' : threadId ? 'local' : '')).slice(0, 32),
        title: String(metaInput.title || '').slice(0, 300),
        model: String(metaInput.model || '').slice(0, 200),
      });
      if (metaInput.system_prompt != null) metadata.system_prompt = String(metaInput.system_prompt);
      if (metaInput.temperature != null && Number.isFinite(Number(metaInput.temperature))) {
        metadata.temperature = Number(metaInput.temperature);
      }
      if (metaInput.max_tokens != null && Number.isFinite(Number(metaInput.max_tokens))) {
        metadata.max_tokens = Number(metaInput.max_tokens);
      }
    }

    const rawContext = req.body?.context && typeof req.body.context === 'object' && !Array.isArray(req.body.context)
      ? req.body.context : {};
    const reportSource = String(metadata.source || source || '').slice(0, 16);
    const result = await pool.query(
      `INSERT INTO agent_error_reports
        (user_id, thread_id, conversation_id, report_type, source, context,
         tool_name, tool_call_id, error_message, transcript, message_count, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb, $11, $12::jsonb) RETURNING id`,
      [
        req.authUser.id,
        threadId,
        conversationId,
        reportType,
        reportSource,
        JSON.stringify(rawContext),
        String(req.body?.tool_name || '').slice(0, 120),
        String(req.body?.tool_call_id || '').slice(0, 120),
        errorMessage,
        JSON.stringify(transcript),
        transcript.length,
        JSON.stringify(metadata)
      ]
    );
    res.json({ ok: true, id: result.rows[0].id, report_type: reportType });
  } catch (error) {
    console.error('[agent error-reports] 上报失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
module.exports.ensureAgentSchema = ensureAgentSchema;
