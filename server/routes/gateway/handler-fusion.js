'use strict';

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const { processFusion } = require('../../fusion');
const { billingAttemptWeights } = require('../../fusion/billing');
const { finalizeJsonSignature } = require('../../utils/api-signature');
const { recordUsageAndDeduct } = require('../../utils/balance');
const { clientIp } = require('../../utils/error-records');
const { scrubInjectedEcho } = require('../../utils/inject-prompt-scrub');
const { redactMediaForStorage } = require('../../utils/media-redact');
const { recordQuotaData } = require('../../utils/quota-data');
const { clientMetaFromReq } = require('../../utils/request-source');
const requestLifecycle = require('../../utils/request-lifecycle');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  usageMetricPlaceholders,
  usageMetricValues,
} = require('../../utils/request-metrics');
const { formatSSE } = require('../../protocol/sse');
const { adjustBillingCost } = require('./billing-hook');
const { captureCallError, modelIdentityValues } = require('./identity');
const { buildUsagePluginMeta } = require('./providers');

async function persistFusionUsage(req, result, messages, startTime, stream) {
  const { promptTokens: fusionPromptTokens, completionTokens: fusionCompletionTokens,
    weightedTokens: totalWeightedTokens, totalTokens } = result.billing;

  if (totalWeightedTokens <= 0 && totalTokens <= 0) return;
  const fusionPointsCost = totalWeightedTokens / 1000000;
  const signal = req._requestLifecycle?.signal;
  let usageResult;
  try {
    signal?.throwIfAborted();
    const adjustedPointsCost = await adjustBillingCost(totalWeightedTokens, fusionPointsCost, {
      userId: req.apiUser.userId,
      teamId: req.apiUser.teamId,
      model: 'fusion',
      provider: null,
      requestType: 'fusion',
    });
    const pluginMeta = await buildUsagePluginMeta({
      userId: req.apiUser.userId,
      model: 'fusion',
      provider: null,
      requestType: 'fusion',
      apiKeyId: req.apiUser.keyId,
    }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);

    const fusionMetrics = getRequestMetrics(req).fallbackSnapshot({
      stream: !!stream, promptTokens: fusionPromptTokens, completionTokens: fusionCompletionTokens
    });
    const writeUsageDetail = (client, { pointsToDeduct: actualDeduct }) => client.query(
      `INSERT INTO fusion_usage_records (user_id, api_key_id, config_id, panel_results, judge_result,
       final_content, total_tokens, total_cost, latency_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [req.apiUser.userId, req.apiUser.keyId, null,
       JSON.stringify(result.panelResults || []),
       JSON.stringify(result.judgeResult || {}),
       result.content || null, totalTokens, actualDeduct, result.fusion?.total_latency || 0]
    );
    signal?.throwIfAborted();
    usageResult = await recordUsageAndDeduct({ pool, signal, writeUsageDetail, quotaAttemptWeights: result.billing[billingAttemptWeights] ?? new Map(),
      usageQuery: `INSERT INTO usage_records (user_id, api_key_id, tokens_used, prompt_tokens, completion_tokens, cached_tokens, image_tokens, equivalent_requests,
       weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, ${usageMetricPlaceholders(23)}) RETURNING id`, usageValues: [req.apiUser.userId, req.apiUser.keyId, totalTokens,
       fusionPromptTokens, fusionCompletionTokens, result.billing.cachedTokens || 0, result.billing.imageTokens || 0, result.billing.equivalentRequests || 0,
       totalWeightedTokens, null, 'fusion',
       JSON.stringify(redactMediaForStorage(messages)), result.content || null, 0,
       Date.now() - startTime, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
       pluginMeta, ...modelIdentityValues(req, true), ...usageMetricValues(fusionMetrics)], userId: req.apiUser.userId,
      weightedTokens: totalWeightedTokens, equivalentRequests: result.billing.equivalentRequests || 0,
      imageTokens: result.billing.imageTokens || 0, pointsCost: adjustedPointsCost });
    if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
  } catch (error) {
    signal?.throwIfAborted();
    throw Object.assign(new Error('Billing failed; request was not charged.', { cause: error }), { code: 'fusion_billing_failed' });
  }
  req._usageRecordId = usageResult.id || null;
  try {
    recordQuotaData(req.apiUser.userId, 'fusion', totalTokens, totalWeightedTokens, usageResult.pointsToDeduct);
  } catch (error) {
    Logger.error('[Fusion] 配额缓存记录错误:', error);
  }
}

async function handleFusionRequest(req, res, format = 'openai') {
  if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
    const out = await pluginHooks.apply('gateway:requestReceived', { body: req.body }, { model: req.body?.model || 'fusion', requestType: 'fusion' });
    if (out?.shortCircuit) return res.status(out.status || 200).json(out.body ?? {});
    if (out?.body !== undefined) req.body = out.body;
  }
  const requestExtensions = await require('./plugin-pipeline').applyGatewayRequestExtensions(req, { model: req.body?.model || 'fusion', requestType: 'fusion' });
  if (requestExtensions?.blocked) {
    for (const [header, value] of Object.entries(requestExtensions.headers || {})) { try { res.setHeader(header, value); } catch {} }
    return res.status(requestExtensions.status || 400).json(requestExtensions.body ?? {});
  }
  const { messages, temperature, max_tokens, stream, fusion_preset, tools, tool_choice, response_format } = req.body;

  Logger.info(`[Fusion] 收到请求: stream=${!!stream}, messages=${messages?.length}, user=${req.apiUser.username}, format=${format}`);

  const sendFusionError = (status, type, message) => {
    if (format === 'anthropic') {
      return res.status(status).json({ type: 'error', error: { type: type === 'server_error' ? 'api_error' : type, message } });
    }
    return res.status(status).json({ error: { message, type } });
  };

  if (!messages || !Array.isArray(messages)) {
    return sendFusionError(400, 'invalid_request_error', 'Missing required parameters: messages');
  }

  try {
    const startTime = Date.now();
    const result = await processFusion(
      { messages, temperature, max_tokens, fusion_preset, tools, tool_choice, response_format },
      req,
      {
        stream: !!stream,
        res: stream ? res : null,
        format,
        tools,
        tool_choice,
        response_format,
        requestContext: req._upstreamAttemptContext,
        signal: req._requestLifecycle?.signal,
        requestUserId: req.apiUser.userId,
        beforeStreamSuccess: result => persistFusionUsage(req, result, messages, startTime, true),
        apiKeyFusionConfig: {
          panel_models: req.apiUser.fusionPanelModels || [],
          judge_model_id: req.apiUser.fusionJudgeModelId || '',
          outer_model_id: req.apiUser.fusionOuterModelId || '',
          synthesis_prompt_enabled: req.apiUser.fusionSynthesisPromptEnabled !== false
        }
      }
    );

    // 注入提示词回显净化：Fusion 合成输出在组装响应/入库前统一剥离（仅启用注入的请求）
    if (!stream && req.apiUser?.injectPrompt && typeof result.content === 'string') {
      result.content = scrubInjectedEcho(result.content, { exactText: req.apiUser.injectPrompt });
    }

    let jsonResponse;
    if (!stream) {
      if (format === 'anthropic') {
        const response = {
          id: 'msg_fusion_' + Date.now(),
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: result.content || '' }],
          model: 'fusion',
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: Math.max(0, (result.usage?.promptTokens || 0)
              - (result.usage?.cachedTokens || 0) - (result.usage?.cacheCreationTokens || 0)),
            output_tokens: result.usage?.completionTokens || 0,
            cache_read_input_tokens: result.usage?.cachedTokens || 0,
            cache_creation_input_tokens: result.usage?.cacheCreationTokens || 0
          },
          fusion: result.fusion
        };
        jsonResponse = response;
      } else {
        const response = {
          id: 'chatcmpl-fusion-' + Date.now(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'fusion',
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: result.content
            },
            finish_reason: 'stop'
          }],
          usage: {
            prompt_tokens: result.usage?.promptTokens || 0,
            completion_tokens: result.usage?.completionTokens || 0,
            total_tokens: (result.usage?.promptTokens || 0) + (result.usage?.completionTokens || 0),
            prompt_tokens_details: {
              cached_tokens: result.usage?.cachedTokens || 0,
              ...(result.usage?.cacheCreationTokens ? { cache_creation_tokens: result.usage.cacheCreationTokens } : {})
            }
          },
          fusion: result.fusion
        };
        jsonResponse = response;
      }
    }

    if (!stream) await persistFusionUsage(req, result, messages, startTime, false);

    if (jsonResponse && !res.destroyed && !req._requestLifecycle?.signal.aborted) {
      try {
        await finalizeJsonSignature(req, res, format, jsonResponse, {
          model: 'fusion',
          normalized: {
            promptTokens: result.usage?.promptTokens || 0,
            completionTokens: result.usage?.completionTokens || 0,
            cachedTokens: result.usage?.cachedTokens || 0
          }
        });
      } catch (error) {
        Logger.warn(`[Fusion] 签名生成失败: ${error.message}`);
      }
      if (!res.destroyed && !req._requestLifecycle?.signal.aborted) {
        let finalResponse = jsonResponse;
        if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
          const replaced = await pluginHooks.applyFinalResponseHeaders(res, { provider: null, model: 'fusion', requestType: 'fusion' }, jsonResponse);
          if (replaced && typeof replaced === 'object') finalResponse = replaced;
        }
        res.json(finalResponse);
      }
    }
    Logger.info(`[Fusion] 完成: latency=${Date.now() - startTime}ms, tokens=${result.billing.totalTokens}, weightedTokens=${result.billing.weightedTokens}`);
  } catch (error) {
    const denied = error?.code === 'model_access_denied';
    const billingFailed = error?.code === 'fusion_billing_failed';
    const status = denied ? 403 : 500;
    Logger.error(`[Fusion] 处理失败: ${error.message}, code=${error.code || 'unknown'}, stack=${error.stack}`);
    captureCallError(req, {
      modelId: 'fusion', requestType: 'fusion',
      status, error, isFinal: true
    });
    if (res.destroyed || res.writableEnded || res.writableFinished || req.aborted || req._requestLifecycle?.signal.aborted) return;
    if (res.headersSent && stream) {
      const downstream = requestLifecycle.watchResponseStream(res, req._requestLifecycle?.signal);
      try {
        const message = billingFailed ? error.message : 'Fusion processing failed';
        const frame = format === 'anthropic'
          ? { event: 'error', data: { type: 'error', error: { type: 'api_error', message } } }
          : { data: { error: { type: 'server_error', message } } };
        if (!downstream.signal.aborted && res.write(formatSSE(frame)) === false) {
          await requestLifecycle.waitForResponseDrain(res, downstream.signal);
        }
        if (!downstream.signal.aborted) res.end();
      } catch {
        if (!downstream.signal.aborted) res.destroy();
      } finally {
        downstream.dispose();
      }
      return;
    }
    if (!res.headersSent) {
      if (billingFailed) return sendFusionError(500, 'server_error', error.message);
      if (format === 'anthropic') {
        res.status(status).json({ type: 'error', error: { type: denied ? 'permission_error' : 'api_error', message: error.message, ...(denied ? { code: 'model_access_denied' } : {}) } });
      } else {
        res.status(status).json({ error: { message: denied ? error.message : 'Fusion processing failed: ' + error.message, type: denied ? 'permission_error' : 'server_error', ...(denied ? { code: 'model_access_denied' } : {}) } });
      }
    }
  }
}

module.exports = { handleFusionRequest };
