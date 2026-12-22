const express = require('express');
const { createModelIdentity } = require('../utils/model-identity');
const { createRequestLifecycle, waitForResponseDrain } = require('../utils/request-lifecycle');
const { watchClientStreamReader } = require('../utils/stream-reader-cleanup');
const router = express.Router();
const { requestMiddleware: quotaRequestMiddleware, quotaFetch } = require('../utils/quota-request-context');
router.use(quotaRequestMiddleware);
const { pool } = require('../models/database');
const { requireAuth } = require('../middleware/auth');
const Logger = require('../logger');
const config = require('../config-loader');
const { normalizeUsageTokens, mergeAnthropicUsageSnapshot, mergeOpenAIUsageFrame } = require('../utils/token-normalize');
const { calculateCost } = require('../utils/billing');
const { redactMediaForStorage } = require('../utils/media-redact');
const { recordQuotaData } = require('../utils/quota-data');
const { recordModelCall } = require('../utils/model-uptime');
const { recordLiveCallTest } = require('../utils/model-test');
const { canConsumePoints } = require('../utils/points-deduct');
const { recordUsageAndDeduct } = require('../utils/balance');
const { adjustBillingCost } = require('./gateway/billing-hook');
const { clientMetaFromReq } = require('../utils/request-source');
const { notifyUser, NOTIFICATION_TYPES } = require('../utils/notifications');
const { resolveModelConfig } = require('../utils/resolved-model-access');
const { readProviderCandidates } = require('../utils/provider-candidates');
const { selectHealthyWeighted } = require('../utils/provider-selector');
const pluginHooks = require('../plugins/hooks');
const gatewayPluginPipeline = require('./gateway/plugin-pipeline');
const { convertOpenAIContentToAnthropic } = require('./gateway/formats-messages');
const { createPlaygroundSseReader, finalizePlaygroundStream, recordPlaygroundUsageIfCompleted } = require('../utils/playground-stream-state');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  usageMetricPlaceholders,
  usageMetricValues
} = require('../utils/request-metrics');

const UPSTREAM_TIMEOUT = 60000;
const UPSTREAM_STREAM_TIMEOUT = 300000; // 流式请求超时 5 分钟

// 判断模型是否支持思考模式
function supportsThinking(model, providerId) {
  // DeepSeek 模型支持思考切换
  if (providerId === 'deepseek' && model.startsWith('deepseek-')) return true;
  // Anthropic Claude 模型支持思考
  if (providerId === 'anthropic') return true;
  // OpenAI o1/o3 系列支持 reasoning_effort
  if (providerId === 'openai' && /^(o1|o3|o4)/.test(model)) return true;
  return false;
}

// 判断模型是否支持思考强度调节
function supportsThinkingBudget(model, providerId) {
  // Anthropic 支持 budget_tokens
  if (providerId === 'anthropic') return true;
  // OpenAI o1/o3 支持 reasoning_effort
  if (providerId === 'openai' && /^(o1|o3|o4)/.test(model)) return true;
  return false;
}

const { getPrimaryApiKey, buildKeyAttemptOrder } = require('../utils/provider-keys');

async function getEffectiveApiKey(provider) {
  return getPrimaryApiKey(provider) || null;
}

/** 固定密钥多 Key 尝试序（Playground 简化：无脚本刷新） */
async function resolvePlaygroundKeyAttempts(provider) {
  const keyMode = String(provider?.key_mode || 'fixed').trim().toLowerCase();
  if (keyMode !== 'fixed') {
    let pluginKeyMode = null;
    try { pluginKeyMode = require('../utils/provider-extension-registry').getKeyMode(keyMode); } catch (_) { pluginKeyMode = null; }
    if (pluginKeyMode || keyMode === 'script') {
      try {
        const fresh = await require('../key-refresher').ensureFreshKey(provider);
        if (fresh) return [fresh];
      } catch (error) {
        Logger.warn(`[Playground] 动态密钥获取失败，回退固定 Key: ${error.message}`);
      }
    }
  }
  const order = buildKeyAttemptOrder(provider);
  if (order.length) return order;
  const k = getPrimaryApiKey(provider);
  return k ? [k] : [];
}

router.post('/chat', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  let { model, messages, temperature, max_tokens, top_p, stream, thinking, thinking_budget, reasoning_effort } = req.body;

  if (!model || !messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: '缺少必要参数' });
  }
  if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
    const received = await gatewayPluginPipeline.applyGatewayRequestReceived(req, { requestType: 'playground', model });
    if (received.handled) return res.status(received.status || 200).json(received.body ?? {});
    ({ model, messages, temperature, max_tokens, top_p, stream, thinking, thinking_budget, reasoning_effort } = req.body);
    if (!model || !messages || !Array.isArray(messages)) {
      return res.status(400).json({ error: '缺少必要参数' });
    }
  }

  const requestedModel = model;
  let modelIdentity = null;
  let streamAbortController = null;
  let streamTimeout = null;
  let timeoutAborted = false;
  const lifecycle = createRequestLifecycle(req, res);
  try {
    const userResult = await pool.query('SELECT balance, team_id FROM users WHERE id = $1', [userId]);
    const account = userResult.rows[0];
    if (!account || !await canConsumePoints({ userId, teamId: account.team_id, balance: account.balance })) {
      notifyUser(userId, NOTIFICATION_TYPES.QUOTA_INSUFFICIENT, '配额已用尽且积分不足，请及时充值或调整额度。', { source: 'playground' }).catch(() => {});
      return res.status(402).json({ error: '配额已用尽且积分不足' });
    }

    const modelConfig = await resolveModelConfig(pool, model);
    if (!modelConfig) {
      return res.status(404).json({ error: `模型 '${model}' 不存在或已禁用` });
    }
    // 使用 upstream_model_id 作为发给上游的模型名
    model = modelConfig.upstream_model_id || modelConfig.id;

    // TestModel 特殊处理：直接返回固定文本，不调用外部 API
    if (modelConfig.id === 'test-model' || model === 'test-model') {
      Logger.info(`[Playground] TestModel: 直接返回固定文本, stream=${!!stream}`);
      const testModelText = '这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！';
      const testModelThinking = '用户想要测试一个模型。这是一个测试模型，它只会返回固定的文本内容。我应该先思考一下如何回复，然后返回预设的文本。这个测试模型主要用于验证系统的流式传输功能是否正常工作，包括思考过程的流式输出和正文的流式输出。思考过程应该先输出，然后再输出正文内容。';
      
      if (stream !== false) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        const chunkSize = 5;
        const delayMs = 30;
        let phase = 'thinking'; // 'thinking' -> 'content'
        let index = 0;

        const sendChunk = () => {
          if (phase === 'thinking') {
            if (index >= testModelThinking.length) {
              phase = 'content';
              index = 0;
              setTimeout(sendChunk, delayMs);
              return;
            }

            const chunk = testModelThinking.slice(index, index + chunkSize);
            index += chunkSize;

            res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: chunk }, index: 0 }] })}\n\n`);
            setTimeout(sendChunk, delayMs);
          } else {
            if (index >= testModelText.length) {
              res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }

            const chunk = testModelText.slice(index, index + chunkSize);
            index += chunkSize;

            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, index: 0 }] })}\n\n`);
            setTimeout(sendChunk, delayMs);
          }
        };

        sendChunk();
      } else {
        res.json({
          id: 'chatcmpl-test-' + Date.now(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: model,
          choices: [{ index: 0, message: { role: 'assistant', content: testModelText, reasoning_content: testModelThinking }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
        });
      }
      return;
    }

    // 获取供应商（支持同组负载均衡）
    const snapshot = await readProviderCandidates(pool, modelConfig.provider, { decryptApiKey: false });
    if (!snapshot) {
      return res.status(500).json({ error: '供应商未配置' });
    }
    const { candidates, provider: configuredProvider } = snapshot;
    let selectedCandidates = candidates;
    if (pluginHooks.hasSubscribers('provider:select') && typeof pluginHooks.apply === 'function') {
      try {
        const out = await pluginHooks.apply('provider:select', { candidates: selectedCandidates.map(item => ({ ...item })) }, { providerId: configuredProvider.id, group: configuredProvider.grp || '' });
        if (Array.isArray(out?.candidates) && out.candidates.length) selectedCandidates = out.candidates;
      } catch (err) {
        Logger.warn(`[Playground provider:select] 钩子异常: ${err.message}`);
      }
    }
    const provider = selectedCandidates.length === 1
      ? selectedCandidates[0]
      : selectHealthyWeighted(selectedCandidates, `provider:${configuredProvider.grp}`);
    if (candidates.length > 1) {
      Logger.info(`[Playground] 供应商组 "${configuredProvider.grp}": 从 ${candidates.length} 个中选择 ${provider.id}`);
    }

    const playgroundFormat = String(provider.format || 'openai').toLowerCase();
    let playgroundPluginFormat = null;
    try { playgroundPluginFormat = playgroundFormat === 'openai' || playgroundFormat === 'anthropic' ? null : require('../utils/provider-extension-registry').getFormat(playgroundFormat); } catch (_) { playgroundPluginFormat = null; }
    if (!playgroundPluginFormat && ['gemini', 'google'].includes(playgroundFormat)) {
      return res.status(400).json({
        error: 'Playground 暂不支持 Gemini 供应商，请改用 OpenAI / Anthropic / Responses 供应商',
        code: 'unsupported_provider_format'
      });
    }

    const keyAttempts = await resolvePlaygroundKeyAttempts(provider);
    if (!keyAttempts.length) {
      return res.status(500).json({ error: '供应商 API Key 未配置' });
    }

    const isStream = stream !== false;
    const upstreamBody = {
      model,
      messages: messages.map(m => ({ role: m.role, content: m.content })),
      stream: isStream
    };
    if (isStream) {
      upstreamBody.stream_options = { include_usage: true };
    }
    if (temperature !== undefined) upstreamBody.temperature = temperature;
    if (max_tokens !== undefined) upstreamBody.max_tokens = max_tokens;
    if (top_p !== undefined) upstreamBody.top_p = top_p;

    // 处理思考模式参数
    const effectiveThinking = thinking !== false; // 默认启用思考
    if (provider.format === 'anthropic') {
      // Anthropic: 使用 thinking 参数
      if (effectiveThinking) {
        const budgetTokens = thinking_budget || max_tokens || 4096;
        upstreamBody.thinking = { type: 'enabled', budget_tokens: budgetTokens };
        upstreamBody.max_tokens = budgetTokens + 4096; // 需要额外空间给非思考内容
      }
    } else if (/^(o1|o3|o4)/.test(model)) {
      // OpenAI o1/o3/o4: 使用 reasoning_effort 参数
      if (!effectiveThinking) {
        upstreamBody.reasoning_effort = 'low';
      } else if (reasoning_effort) {
        upstreamBody.reasoning_effort = reasoning_effort;
      }
    }

    const { upstreamUrl, validateUrl } = require('../utils/url-validator');
    let url;
    if (playgroundPluginFormat) {
      const built = typeof playgroundPluginFormat.buildUrl === 'function'
        ? playgroundPluginFormat.buildUrl(provider, upstreamBody.model, { stream: isStream })
        : '';
      url = typeof built === 'string' ? built : (built?.url || '');
      if (url && !/^https?:\/\//i.test(url)) url = upstreamUrl(provider.base_url, url.startsWith('/') ? url : '/' + url);
      if (typeof playgroundPluginFormat.encodeRequest === 'function') {
        const encoded = playgroundPluginFormat.encodeRequest({
          model: upstreamBody.model,
          messages,
          maxTokens: max_tokens,
          temperature,
          topP: top_p,
          stream: isStream,
        }, { stream: isStream, provider });
        if (encoded && typeof encoded === 'object') {
          for (const key of Object.keys(upstreamBody)) delete upstreamBody[key];
          Object.assign(upstreamBody, encoded);
        }
      }
    } else if (provider.format === 'anthropic') {
      url = upstreamUrl(provider.base_url, '/messages');
      const systemMsg = messages.find(m => m.role === 'system');
      const nonSystem = messages.filter(m => m.role !== 'system').map(m => ({
        ...m,
        content: convertOpenAIContentToAnthropic(m.content),
      }));
      upstreamBody.messages = nonSystem;
      // 对于 Anthropic，如果启用了思考，max_tokens 已经在上面设置过了
      if (!effectiveThinking || !upstreamBody.thinking) {
        upstreamBody.max_tokens = max_tokens || 4096;
      }
      if (systemMsg) upstreamBody.system = systemMsg.content;
    } else {
      url = upstreamUrl(provider.base_url, '/chat/completions');
    }

    const urlCheck = await validateUrl(url, { allowPrivate: false });
    if (!urlCheck.ok) {
      return res.status(400).json({ error: `供应商 URL 校验失败: ${urlCheck.error}` });
    }

    modelIdentity = createModelIdentity(requestedModel, upstreamBody.model);

    // 多 Key：顺序 / 权重尝试，失败后 fallback
    streamAbortController = isStream ? new AbortController() : null;
    streamTimeout = isStream ? setTimeout(() => {
      timeoutAborted = true;
      streamAbortController.abort(new DOMException('Upstream stream timed out', 'TimeoutError'));
    }, UPSTREAM_STREAM_TIMEOUT) : null;
    let response = null;
    let lastErrText = '';
    let lastStatus = 502;
    for (let ki = 0; ki < keyAttempts.length; ki++) {
      if (streamAbortController?.signal.aborted) {
        lastErrText = '流式请求超时或已取消';
        lastStatus = 504;
        response = null;
        break;
      }
      const apiKey = keyAttempts[ki];
      let headers = provider.format === 'anthropic'
        ? {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01'
          }
        : {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          };
      if (playgroundPluginFormat) {
        headers = { 'Content-Type': 'application/json' };
        if (typeof playgroundPluginFormat.authHeaders === 'function') {
          const auth = playgroundPluginFormat.authHeaders({ ...provider, api_key: apiKey });
          if (auth && typeof auth === 'object' && !Array.isArray(auth)) Object.assign(headers, auth);
          else headers.Authorization = `Bearer ${apiKey}`;
        } else {
          headers.Authorization = `Bearer ${apiKey}`;
        }
      }
      let requestUrl = urlCheck.url.toString();
      let requestBodyText = JSON.stringify(upstreamBody);
      if (pluginHooks.hasSubscribers('gateway:beforeUpstream')) {
        const originalPayload = { url: requestUrl, headers: { ...headers }, bodyText: requestBodyText, model, provider: provider?.id || null, providerId: provider?.id || null };
        try {
          const out = await pluginHooks.applyBeforeUpstream(originalPayload, {
            provider: { id: provider.id, name: provider.name, format: provider.format || 'openai' },
            model, requestType: 'playground'
          }, { authorizedModel: model, authorizedProviderId: provider?.id || null });
          if (out?.changed && out.override) {
            requestUrl = out.override.url || requestUrl;
            headers = out.override.headers || headers;
            requestBodyText = out.override.bodyText ?? requestBodyText;
          }
        } catch (hookErr) {
          if (hookErr?.code && String(hookErr.code).startsWith('plugin_')) {
            if (streamTimeout) { clearTimeout(streamTimeout); streamTimeout = null; }
            return res.status(hookErr.status || 400).json({ error: hookErr.message, code: hookErr.code });
          }
          Logger.warn(`[Playground beforeUpstream] 钩子失败: ${hookErr.message}`);
        }
      }
      try {
        response = await quotaFetch(requestUrl, {
          quotaProvider: { ...provider, api_key: apiKey },
          quotaKey: apiKey,
          quotaModel: modelConfig,
          quotaObserveParsedStream: isStream,
          method: 'POST',
          headers,
          body: requestBodyText,
          signal: AbortSignal.any([lifecycle.signal, streamAbortController?.signal || AbortSignal.timeout(UPSTREAM_TIMEOUT)]),
          redirect: 'manual'
        });
      } catch (fetchErr) {
        if (streamAbortController?.signal.aborted) {
          lastErrText = '流式请求超时或已取消';
          lastStatus = 504;
          response = null;
          break;
        }
        lastErrText = fetchErr.message || 'fetch failed';
        lastStatus = 502;
        response = null;
        if (ki < keyAttempts.length - 1) {
          Logger.warn(`[Playground] Key ${ki + 1}/${keyAttempts.length} 请求失败，切换下一 Key: ${lastErrText}`);
          continue;
        }
        throw fetchErr;
      }
      if (response.ok) break;
      lastStatus = response.status;
      lastErrText = await response.text().catch(() => '');
      if (ki < keyAttempts.length - 1 && (lastStatus === 429 || lastStatus >= 500 || lastStatus === 401 || lastStatus === 403)) {
        Logger.warn(`[Playground] Key ${ki + 1}/${keyAttempts.length} HTTP ${lastStatus}，切换下一 Key`);
        response = null;
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      if (streamTimeout) { clearTimeout(streamTimeout); streamTimeout = null; }
      if (streamAbortController?.signal.aborted && isStream) lastStatus = 504;
      Logger.error(`[Playground] 上游错误: provider=${provider.id}, url=${url}, status=${lastStatus}, body=${String(lastErrText).substring(0, 500)}`);
      recordModelCall(model, false);
      recordLiveCallTest(model, { ok: false, error: `HTTP ${lastStatus}` });
      return res.status(lastStatus || 502).json({ error: `上游服务错误 (${lastStatus})`, detail: String(lastErrText).substring(0, 500) });
    }

    if (isStream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
        await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType: 'playground' });
      }
      res.flushHeaders();

      Logger.stream(`[Playground] SSE 头已发送, 开始流式传输: provider=${provider.id}, model=${model}, url=${url}, format=${provider.format}`);
      const streamStartTime = Date.now();

      const reader = response.body.getReader();
      const readSseChunk = createPlaygroundSseReader(playgroundPluginFormat ? 'plugin' : provider.format, modelIdentity, response.observeQuotaFrame);
      const streamSignal = AbortSignal.any([lifecycle.signal, streamAbortController.signal]);
      let totalContent = '';
      let totalReasoning = '';
      let lastUsage = null;
      const anthropicUsage = {};
      let finishReason = null;
      let chunkCount = 0;
      let sseFrameCount = 0;
      let firstChunkTime = null;
      let streamCompleted = false;
      let streamFailed = false;
      const upstream = watchClientStreamReader(reader, res, streamSignal, count => {
        Logger.warn(`[Playground] 背压等待drain: provider=${provider.id}, model=${model}, 累计=${count}次`);
      });
      const isClientDisconnected = () => lifecycle.aborted || res.destroyed || res.writableEnded;

      try {
        while (true) {
          upstream.assertConnected();
          const { done, value } = await reader.read();
          upstream.assertConnected();
          if (!done && !firstChunkTime) {
            firstChunkTime = Date.now();
            Logger.stream(`[Playground] 收到首个上游chunk: 等待耗时=${firstChunkTime - streamStartTime}ms, chunk大小=${value.length}bytes`);
          }
          if (!done) chunkCount++;

          for (const frame of readSseChunk(value, done)) {
            upstream.assertConnected();
            sseFrameCount++;
            if (frame.kind === 'done') {
              Logger.stream(`[Playground] 收到上游完成事件`);
              streamCompleted = true;
              break;
            }
            const { parsed } = frame;
            let delta;
            if (playgroundPluginFormat) {
              let event = null;
              if (typeof playgroundPluginFormat.decodeStreamEvent === 'function') {
                event = playgroundPluginFormat.decodeStreamEvent(parsed, { mergeUsage: usage => usage });
              }
              if (event && typeof event === 'object') {
                const content = typeof event.delta === 'string' ? event.delta : (typeof event.content === 'string' ? event.content : '');
                const reasoning = typeof event.reasoning === 'string' ? event.reasoning : '';
                if (content) { totalContent += content; delta = { ...(delta || {}), content }; }
                if (reasoning) { totalReasoning += reasoning; delta = { ...(delta || {}), reasoning_content: reasoning }; }
                if (event.usage && typeof event.usage === 'object') mergeOpenAIUsageFrame(lastUsage ||= {}, { usage: event.usage });
                if (event.finishReason) finishReason = event.finishReason;
                if (event.done === true && typeof playgroundPluginFormat.isTerminal === 'function' && playgroundPluginFormat.isTerminal(parsed)) streamCompleted = true;
              } else if (parsed && typeof parsed === 'object') {
                const content = parsed.choices?.[0]?.delta?.content || parsed.delta || '';
                if (typeof content === 'string' && content) { totalContent += content; delta = { content }; }
              }
            } else if (provider.format === 'anthropic') {
              if (parsed.type === 'content_block_delta') {
                if (parsed.delta?.type === 'thinking') {
                  const reasoning = parsed.delta.thinking || '';
                  totalReasoning += reasoning;
                  delta = { reasoning_content: reasoning };
                } else {
                  const content = parsed.delta?.text || '';
                  totalContent += content;
                  delta = { content };
                }
              } else if (parsed.type === 'content_block_start' && parsed.content_block?.type === 'thinking') {
                delta = { reasoning_content: '' };
              } else if (parsed.type === 'message_start') {
                mergeAnthropicUsageSnapshot(anthropicUsage, parsed.message?.usage);
              } else if (parsed.type === 'message_delta') {
                mergeAnthropicUsageSnapshot(anthropicUsage, parsed.usage);
                finishReason = parsed.delta?.stop_reason || finishReason;
              }
            } else {
              const choice = parsed.choices?.[0];
              const content = choice?.delta?.content || '';
              const reasoning = choice?.delta?.reasoning_content || '';
              totalContent += content;
              totalReasoning += reasoning;
              if (parsed.usage || parsed.choices?.some(choice => choice?.usage) || parsed.timings) mergeOpenAIUsageFrame(lastUsage ||= {}, parsed);
              if (choice?.finish_reason) finishReason = choice.finish_reason;
              if (content || reasoning) {
                delta = {};
                if (content) delta.content = content;
                if (reasoning) delta.reasoning_content = reasoning;
              }
            }
            if (delta && typeof delta.content === 'string' && delta.content && pluginHooks.hasSubscribers('gateway:responseChunk') && typeof pluginHooks.maybeRewriteChunk === 'function') {
              const rewritten = await pluginHooks.maybeRewriteChunk(delta.content, { model, requestType: 'playground' });
              if (rewritten === null) delta = { ...delta, content: '' };
              else if (typeof rewritten === 'string' && rewritten !== delta.content) delta = { ...delta, content: rewritten };
            }
            if (delta) await upstream.write(`data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`);
          }
          if (done || streamCompleted) break;
        }
      } catch (err) {
        if (isClientDisconnected()) {
          Logger.stream(`[Playground] 客户端已断开: provider=${provider.id}, model=${model}, 已接收 ${chunkCount} 个chunk, ${sseFrameCount} 帧SSE`);
        } else if (timeoutAborted || err.name === 'TimeoutError') {
          timeoutAborted = true;
          Logger.error(`[Playground] 流式超时 (${UPSTREAM_STREAM_TIMEOUT}ms): url=${url}, model=${model}, 已接收 ${chunkCount} chunks`);
        } else {
          streamFailed = true;
          Logger.error(`[Playground] 流式读取错误: ${err.message}, chunkCount=${chunkCount}`);
        }
      } finally {
        if (!upstream.isDisconnected()) {
          void response.finishQuotaAttempt?.(streamCompleted && !streamFailed);
        }
        await upstream.close();
      }

      const clientDisconnected = isClientDisconnected();
      modelIdentity.finish();
      const streamTerminal = finalizePlaygroundStream({ clientDisconnected, timeoutAborted, streamCompleted, streamFailed });
      if (streamTimeout) { clearTimeout(streamTimeout); streamTimeout = null; }
      if (streamTerminal !== 'completed') {
        if (!clientDisconnected && !res.writableEnded) {
          res.end(playgroundStreamError('上游流式响应失败', 'upstream_stream_error'));
        }
        streamAbortController?.abort();
        recordModelCall(model, false);
        recordLiveCallTest(model, { ok: false, error: clientDisconnected ? 'client disconnected' : timeoutAborted ? 'upstream timeout' : 'upstream stream error' });
        return;
      }

      const normalized = provider.format === 'anthropic'
        ? normalizeUsageTokens(anthropicUsage, 'anthropic')
        : normalizeUsageTokens(lastUsage, 'openai');

      const totalTokens = (normalized.promptTokens || 0) + (normalized.completionTokens || 0);
      // 倍率计费
      let weightedTokens = 0;
      let equivalentRequests = 0;
      let imageTokens = 0;
      let pointsCost = 0;
      if (totalTokens > 0) {
        const calculated = calculateCost(modelConfig, normalized, req.body);
        weightedTokens = calculated.weightedTokens;
        equivalentRequests = calculated.equivalentRequests;
        imageTokens = calculated.imageTokens;
        pointsCost = calculated.pointsCost;
      }

      Logger.stream(`[Playground] 流式传输统计: chunkCount=${chunkCount}, sseFrameCount=${sseFrameCount}, contentLength=${totalContent.length}, reasoningLength=${totalReasoning.length}, 首chunk耗时=${firstChunkTime ? firstChunkTime - streamStartTime : '-'}ms, 客户端断开=${clientDisconnected}, 背压次数=${upstream.backpressureCount}`);
      Logger.info(`[Playground] 流式完成: model=${model}, promptTokens=${normalized.promptTokens}, completionTokens=${normalized.completionTokens}, totalTokens=${totalTokens}, points=${pointsCost}`);
      const requestParams = { temperature, max_tokens, top_p, thinking: effectiveThinking, thinking_budget, reasoning_effort };
      await recordPlaygroundUsageIfCompleted({ streamCompleted, clientDisconnected, timeoutAborted, streamFailed }, recordUsage, [userId, modelConfig.id, totalTokens, weightedTokens, equivalentRequests, imageTokens, pointsCost, messages, totalContent, normalized, totalReasoning, requestParams, finishReason, req, modelIdentity.snapshot(), lifecycle.signal]);
      lifecycle.signal.throwIfAborted();
      if (res.write('data: [DONE]\n\n') === false) await waitForResponseDrain(res, lifecycle.signal);
      res.end();
      recordModelCall(model, true);
      recordLiveCallTest(model, {
        ok: true,
        latency_ms: typeof streamStartTime === 'number' ? Date.now() - streamStartTime : undefined,
        promptTokens: normalized?.promptTokens,
        completionTokens: normalized?.completionTokens
      });
    } else {
      let data = await response.json();
      if (playgroundPluginFormat && data && typeof data === 'object' && typeof playgroundPluginFormat.decodeResponse === 'function') {
        try {
          const decoded = playgroundPluginFormat.decodeResponse(data, { provider });
          if (decoded && typeof decoded === 'object') {
            const content = typeof decoded.content === 'string' ? decoded.content
              : (decoded.choices?.[0]?.message?.content ?? '');
            const usage = decoded.usage && typeof decoded.usage === 'object' ? decoded.usage : null;
            data = {
              choices: [{ index: 0, message: { role: 'assistant', content: typeof content === 'string' ? content : '' }, finish_reason: decoded.finishReason || 'stop' }],
              usage: usage ? {
                ...usage,
                prompt_tokens: usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? 0,
                completion_tokens: usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? 0,
              } : undefined,
              model: decoded.model || data?.model,
            };
          }
        } catch (decodeError) {
          Logger.warn(`[Playground] 插件格式响应解析失败: ${decodeError.message}`);
        }
      }
      if (pluginHooks.hasSubscribers('gateway:upstreamResponse') && typeof pluginHooks.applyUpstreamResponse === 'function') {
        const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: data }, {
          provider: { id: provider.id, name: provider.name }, model, requestType: 'playground'
        });
        if (rewritten !== undefined && rewritten !== null) data = rewritten;
      }
      modelIdentity.observe(data);
      modelIdentity.finish();

      let normalized;
      let reply = data;
      if (provider.format === 'anthropic') {
        normalized = normalizeUsageTokens(data.usage, 'anthropic');
        reply = {
          id: data.id || 'chatcmpl-' + Date.now(),
          choices: [{
            message: { role: 'assistant', content: data.content?.[0]?.text || '' },
            finish_reason: data.stop_reason === 'end_turn' ? 'stop' : data.stop_reason || 'stop'
          }],
          usage: {
            prompt_tokens: normalized.promptTokens,
            completion_tokens: normalized.completionTokens,
            total_tokens: normalized.totalTokens,
            ...(normalized.cachedTokens || normalized.cacheCreationTokens ? {
              prompt_tokens_details: {
                ...(normalized.cachedTokens ? { cached_tokens: normalized.cachedTokens } : {}),
                ...(normalized.cacheCreationTokens ? { cache_creation_tokens: normalized.cacheCreationTokens } : {})
              }
            } : {})
          }
        };
      } else {
        normalized = normalizeUsageTokens(data.usage, 'openai');
      }
      if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
        const replaced = await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType: 'playground' }, reply);
        if (replaced && typeof replaced === 'object') reply = replaced;
      }

      const totalTokens = (normalized.promptTokens || 0) + (normalized.completionTokens || 0);
      // 倍率计费
      let weightedTokens = 0;
      let equivalentRequests = 0;
      let imageTokens = 0;
      let pointsCost = 0;
      if (totalTokens > 0) {
        const calculated = calculateCost(modelConfig, normalized, req.body);
        weightedTokens = calculated.weightedTokens;
        equivalentRequests = calculated.equivalentRequests;
        imageTokens = calculated.imageTokens;
        pointsCost = calculated.pointsCost;
      }

      const responseContent = data.choices?.[0]?.message?.content || data.content?.[0]?.text || null;
      const reasoningContent = data.choices?.[0]?.message?.reasoning_content || data.choices?.[0]?.message?.reasoning || null;
      const finishReason = data.choices?.[0]?.finish_reason || data.stop_reason || null;
      Logger.info(`[Playground] 非流式完成: model=${model}, promptTokens=${normalized.promptTokens}, completionTokens=${normalized.completionTokens}, totalTokens=${totalTokens}, points=${pointsCost}`);
      const requestParams = { temperature, max_tokens, top_p, thinking: effectiveThinking, thinking_budget, reasoning_effort };
      await recordUsage(userId, modelConfig.id, totalTokens, weightedTokens, equivalentRequests, imageTokens, pointsCost, messages, responseContent, normalized, reasoningContent, requestParams, finishReason, req, modelIdentity.snapshot(), lifecycle.signal);
      lifecycle.signal.throwIfAborted();
      res.json(reply);
      recordModelCall(model, true);
      recordLiveCallTest(model, {
        ok: true,
        promptTokens: normalized?.promptTokens,
        completionTokens: normalized?.completionTokens
      });
    }
  } catch (error) {
    if (streamTimeout) { clearTimeout(streamTimeout); streamTimeout = null; }
    streamAbortController?.abort();
    Logger.error(`[Playground] 错误: model=${model}, userId=${userId}, error=${error.message}, stack=${error.stack}`);
    if (model) {
      recordModelCall(model, false);
      recordLiveCallTest(model, { ok: false, error: error.message });
    }
    if (lifecycle.aborted || res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.status(500).json({ error: error.billingFailure ? '用量结算失败，请稍后重试' : '服务器错误: ' + error.message });
    } else {
      res.end(error.billingFailure ? playgroundStreamError('用量结算失败，请稍后重试', 'billing_error')
        : playgroundStreamError('上游流式响应失败', 'upstream_stream_error'));
    }
  } finally {
    lifecycle.dispose();
  }
});

function playgroundStreamError(message, type) {
  return `data: ${JSON.stringify({ error: { message, type, terminal: true } })}\n\n`;
}

async function recordUsage(userId, modelId, totalTokens, weightedTokens, equivalentRequests, imageTokens, pointsCost, messages, response, normalized, reasoningContent, requestParams, finishReason, req, identity, signal) {
  const pluginHooks = require('../plugins/hooks');
  const pluginContext = { userId, modelId, provider: null, requestType: 'playground' };
  const adjustedPointsCost = await adjustBillingCost(weightedTokens, pointsCost, pluginContext);
  let pluginMeta = null;
  try {
    const meta = await pluginHooks.applyStatsRecord({}, pluginContext);
    if (meta && Object.keys(meta).length) pluginMeta = meta;
  } catch (error) {
    Logger.warn(`[stats:record] 钩子异常: ${error.message}`);
  }

  const clientMeta = clientMetaFromReq(req || {});
  const promptTokens = normalized?.promptTokens || 0;
  const completionTokens = normalized?.completionTokens || 0;
  const metricsSnapshot = getRequestMetrics(req).fallbackSnapshot({ stream: req.body.stream !== false, promptTokens, completionTokens });
  const usageResult = await recordUsageAndDeduct({
    pool, userId, weightedTokens, equivalentRequests, imageTokens, pointsCost: adjustedPointsCost, signal,
    usageQuery: `INSERT INTO usage_records (user_id, model_id, tokens_used, weighted_tokens, prompt_tokens, completion_tokens,
      provider_id, request_type, messages, response, cost, reasoning_content, request_params, finish_reason, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, cached_tokens, ${USAGE_METRIC_COLUMNS})
      VALUES ($1, $2::text, $3, $4, $5, $6, (SELECT provider FROM models WHERE id = $2::text), 'playground', $7, $8, 0,
        $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, ${usageMetricPlaceholders(19)}) RETURNING id`,
    usageValues: [userId, modelId, totalTokens, weightedTokens, promptTokens, completionTokens,
      messages ? JSON.stringify(redactMediaForStorage(messages)) : null, response || null,
      reasoningContent || null, requestParams ? JSON.stringify(requestParams) : null, finishReason || null,
      clientMeta.requestSource, clientMeta.userAgent, pluginMeta,
      identity.requested_model ?? null, identity.resolved_model ?? null, identity.response_model ?? null,
      Number(normalized?.cachedTokens || 0),
      ...usageMetricValues(metricsSnapshot)],
  });
  try {
    recordQuotaData(userId, modelId, totalTokens, weightedTokens, usageResult.pointsToDeduct);
  } catch (error) {
    Logger.warn(`[Playground计费] 统计缓冲更新失败: ${error.message}`);
  }
}

// 诊断接口：检查 usage_records 表是否存在及字段
router.get('/diagnose', requireAuth, async (req, res) => {
  try {
    const tableCheck = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'usage_records' ORDER BY ordinal_position`);
    const columns = tableCheck.rows.map(r => r.column_name);
    const countResult = await pool.query('SELECT COUNT(*) as total FROM usage_records');
    const recentResult = await pool.query('SELECT id, user_id, model_id, tokens_used, cost, created_at FROM usage_records ORDER BY created_at DESC LIMIT 5');
    res.json({ columns, totalRecords: parseInt(countResult.rows[0].total), recentRecords: recentResult.rows });
  } catch (err) {
    res.json({ error: err.message });
  }
});

// 获取模型思考能力信息
router.get('/thinking-capabilities', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, provider, alias FROM models WHERE enabled = TRUE');
    const capabilities = {};
    for (const m of result.rows) {
      const modelId = m.alias || m.id;
      capabilities[modelId] = {
        supportsThinking: supportsThinking(m.id, m.provider),
        supportsThinkingBudget: supportsThinkingBudget(m.id, m.provider)
      };
    }
    res.json(capabilities);
  } catch (err) {
    res.json({ error: err.message });
  }
});

// 获取 PlayGround 历史记录
router.get('/history', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = parseInt(req.query.offset) || 0;
    const model = req.query.model || null;

    // 仅展示未从 Playground 历史隐藏的记录；用量明细仍保留全部成功行
    let where = 'WHERE user_id = $1 AND request_type = \'playground\' AND COALESCE(history_hidden, FALSE) = FALSE';
    const params = [userId];

    if (model) {
      params.push(model);
      where += ` AND model_id = $${params.length}`;
    }

    const countResult = await pool.query(`SELECT COUNT(*) as total FROM usage_records ${where}`, params);
    const total = parseInt(countResult.rows[0].total);

    const result = await pool.query(`
      SELECT id, model_id, requested_model, resolved_model, response_model, prompt_tokens, completion_tokens, tokens_used, cost,
             reasoning_content, request_params, finish_reason, response, messages,
             created_at
      FROM usage_records
      ${where}
      ORDER BY created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `, [...params, limit, offset]);

    res.json({
      total,
      limit,
      offset,
      records: result.rows.map(r => ({
        id: r.id,
        model: r.model_id,
        requested_model: r.requested_model ?? null,
        resolved_model: r.resolved_model ?? null,
        response_model: r.response_model ?? null,
        promptTokens: r.prompt_tokens,
        completionTokens: r.completion_tokens,
        totalTokens: r.tokens_used,
        cost: parseFloat(r.cost),
        reasoningContent: r.reasoning_content,
        requestParams: r.request_params ? (typeof r.request_params === 'string' ? JSON.parse(r.request_params) : r.request_params) : null,
        finishReason: r.finish_reason,
        response: r.response,
        messages: r.messages ? (typeof r.messages === 'string' ? JSON.parse(r.messages) : r.messages) : null,
        createdAt: r.created_at
      }))
    });
  } catch (err) {
    Logger.error('[获取PlayGround历史] 错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单条 PlayGround 历史详情
router.get('/history/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const result = await pool.query(
      `SELECT id, model_id, requested_model, resolved_model, response_model, prompt_tokens, completion_tokens, tokens_used, cost,
              reasoning_content, request_params, finish_reason, response, messages,
              created_at
       FROM usage_records
       WHERE id = $1 AND user_id = $2 AND request_type = 'playground'
         AND COALESCE(history_hidden, FALSE) = FALSE`,
      [req.params.id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: '记录不存在' });
    }

    const r = result.rows[0];
    res.json({
      id: r.id,
      model: r.model_id,
      requested_model: r.requested_model ?? null,
      resolved_model: r.resolved_model ?? null,
      response_model: r.response_model ?? null,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      totalTokens: r.tokens_used,
      cost: parseFloat(r.cost),
      reasoningContent: r.reasoning_content,
      requestParams: r.request_params ? (typeof r.request_params === 'string' ? JSON.parse(r.request_params) : r.request_params) : null,
      finishReason: r.finish_reason,
      response: r.response,
      messages: r.messages ? (typeof r.messages === 'string' ? JSON.parse(r.messages) : r.messages) : null,
      createdAt: r.created_at
    });
  } catch (err) {
    Logger.error('[获取PlayGround历史详情] 错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 从 PlayGround 历史列表隐藏（软删）：不删除 usage_records，调用记录/统计仍可见
router.delete('/history/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const result = await pool.query(
      `UPDATE usage_records
       SET history_hidden = TRUE
       WHERE id = $1 AND user_id = $2 AND request_type = 'playground'
       RETURNING id`,
      [req.params.id, userId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: '记录不存在' });
    }
    res.json({ success: true });
  } catch (err) {
    Logger.error('[删除PlayGround历史] 错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
