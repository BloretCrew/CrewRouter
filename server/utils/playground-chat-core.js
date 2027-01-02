'use strict';

// 从 routes/playground.js 的 /chat 中抽取的上游模型调用核心。
// 供 /api/playground/chat 路由与 Blora Agent 群聊 runner 共用：
// 负责供应商候选选择、多 Key 轮询、上游请求体构造、SSE 解析、超时与用量归一化。
// 不负责计费落库（调用方决定是否以及如何记账），也不写 HTTP 响应。

const { pool } = require('../models/database');
const Logger = require('../logger');
const { createModelIdentity } = require('./model-identity');
const { normalizeUsageTokens, mergeAnthropicUsageSnapshot, mergeOpenAIUsageSnapshot } = require('./token-normalize');
const { recordModelCall } = require('./model-uptime');
const { recordLiveCallTest } = require('./model-test');
const { readProviderCandidates } = require('./provider-candidates');
const { selectHealthyWeighted } = require('./provider-selector');
const { getPrimaryApiKey, buildKeyAttemptOrder } = require('./provider-keys');
const { createPlaygroundSseReader } = require('./playground-stream-state');
const { createStreamReaderCleanup } = require('./stream-reader-cleanup');
const { quotaFetch } = require('./quota-request-context');
const { upstreamUrl, validateUrl } = require('./url-validator');

const UPSTREAM_TIMEOUT = 60000;
const UPSTREAM_STREAM_TIMEOUT = 300000; // 流式请求超时 5 分钟

/** 固定密钥多 Key 尝试序（Playground 简化：无脚本刷新） */
function resolvePlaygroundKeyAttempts(provider) {
  const order = buildKeyAttemptOrder(provider);
  if (order.length) return order;
  const k = getPrimaryApiKey(provider);
  return k ? [k] : [];
}

function coreError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, playgroundCore: true, ...extra });
}

/**
 * 调用上游模型并流式/一次性返回结果。
 *
 * @param {object} options
 * @param {object} options.modelConfig     已解析的 models 行（含 upstream_model_id 等）
 * @param {string} options.model           上游模型名（modelConfig.upstream_model_id || modelConfig.id）
 * @param {string} options.requestedModel  客户端请求的模型标识（用于 model identity 记录）
 * @param {object} options.requestBody     { messages, temperature, max_tokens, top_p, thinking, thinking_budget, reasoning_effort, stream }
 * @param {AbortSignal} [options.signal]   外部中止信号（客户端断开 / 群聊运行取消）
 * @param {(delta: object) => any} [options.onDelta] SSE 增量回调，delta 形如 { content?, reasoning_content? }
 * @param {() => any} [options.onStreamStart] 上游响应成功、开始读取流之前调用（路由用于发送 SSE 头）
 * @param {number} [options.streamTimeoutMs]
 * @param {number} [options.requestTimeoutMs]
 *
 * @returns {Promise<object>} 流式：{ stream: true, status: 'completed'|'failed'|'timeout'|'aborted', content, reasoning, normalized, finishReason, identity, provider, model }
 *                            非流式：{ stream: false, status: 'completed', data, replyFormat, normalized, identity, provider, model }
 * 上游前置失败（配置/URL/HTTP 非 2xx）抛出带 status/detail/code 的错误，且 playgroundCore=true。
 */
async function streamChatReply({
  modelConfig,
  model,
  requestedModel,
  requestBody = {},
  signal,
  onDelta,
  onStreamStart,
  streamTimeoutMs = UPSTREAM_STREAM_TIMEOUT,
  requestTimeoutMs = UPSTREAM_TIMEOUT
}) {
  const { messages, temperature, max_tokens, top_p, thinking, thinking_budget, reasoning_effort } = requestBody;
  const isStream = requestBody.stream !== false;
  const upstreamModel = model || modelConfig.upstream_model_id || modelConfig.id;

  const snapshot = await readProviderCandidates(pool, modelConfig.provider, { decryptApiKey: false });
  if (!snapshot) throw coreError(500, '供应商未配置');
  const { candidates, provider: configuredProvider } = snapshot;
  const provider = candidates.length === 1
    ? configuredProvider
    : selectHealthyWeighted(candidates, `provider:${configuredProvider.grp}`);
  if (candidates.length > 1) {
    Logger.info(`[Playground] 供应商组 "${configuredProvider.grp}": 从 ${candidates.length} 个中选择 ${provider.id}`);
  }
  if (['gemini', 'google'].includes(String(provider.format || '').toLowerCase())) {
    throw coreError(400, 'Playground 暂不支持 Gemini 供应商，请改用 OpenAI / Anthropic / Responses 供应商', { code: 'unsupported_provider_format' });
  }

  const keyAttempts = resolvePlaygroundKeyAttempts(provider);
  if (!keyAttempts.length) throw coreError(500, '供应商 API Key 未配置');

  const upstreamBody = {
    model: upstreamModel,
    messages: messages.map(m => ({ role: m.role, content: m.content })),
    stream: isStream
  };
  if (isStream) upstreamBody.stream_options = { include_usage: true };
  if (temperature !== undefined) upstreamBody.temperature = temperature;
  if (max_tokens !== undefined) upstreamBody.max_tokens = max_tokens;
  if (top_p !== undefined) upstreamBody.top_p = top_p;

  // 处理思考模式参数
  const effectiveThinking = thinking !== false; // 默认启用思考
  if (provider.format === 'anthropic') {
    if (effectiveThinking) {
      const budgetTokens = thinking_budget || max_tokens || 4096;
      upstreamBody.thinking = { type: 'enabled', budget_tokens: budgetTokens };
      upstreamBody.max_tokens = budgetTokens + 4096; // 需要额外空间给非思考内容
    }
  } else if (/^(o1|o3|o4)/.test(upstreamModel)) {
    if (!effectiveThinking) {
      upstreamBody.reasoning_effort = 'low';
    } else if (reasoning_effort) {
      upstreamBody.reasoning_effort = reasoning_effort;
    }
  }

  let url;
  if (provider.format === 'anthropic') {
    url = upstreamUrl(provider.base_url, '/messages');
    const systemMsg = messages.find(m => m.role === 'system');
    const nonSystem = messages.filter(m => m.role !== 'system');
    upstreamBody.messages = nonSystem;
    if (!effectiveThinking || !upstreamBody.thinking) {
      upstreamBody.max_tokens = max_tokens || 4096;
    }
    if (systemMsg) upstreamBody.system = systemMsg.content;
  } else {
    url = upstreamUrl(provider.base_url, '/chat/completions');
  }

  const urlCheck = await validateUrl(url, { allowPrivate: false });
  if (!urlCheck.ok) throw coreError(400, `供应商 URL 校验失败: ${urlCheck.error}`);

  const modelIdentity = createModelIdentity(requestedModel, upstreamBody.model);

  // 多 Key：顺序 / 权重尝试，失败后 fallback
  const streamAbortController = isStream ? new AbortController() : null;
  let timeoutAborted = false;
  const streamTimeout = isStream ? setTimeout(() => {
    timeoutAborted = true;
    streamAbortController.abort(new DOMException('Upstream stream timed out', 'TimeoutError'));
  }, streamTimeoutMs) : null;
  if (streamTimeout?.unref) streamTimeout.unref();
  const clearStreamTimeout = () => { if (streamTimeout) { clearTimeout(streamTimeout); } };

  let response = null;
  let lastErrText = '';
  let lastStatus = 502;
  let attemptSignal = null;
  for (let ki = 0; ki < keyAttempts.length; ki += 1) {
    if (streamAbortController?.signal.aborted) {
      lastErrText = '流式请求超时或已取消';
      lastStatus = 504;
      response = null;
      break;
    }
    if (signal?.aborted) {
      clearStreamTimeout();
      throw signal.reason || Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    }
    const apiKey = keyAttempts[ki];
    const headers = provider.format === 'anthropic'
      ? { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
      : { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
    const attemptSignals = [signal, streamAbortController ? streamAbortController.signal : AbortSignal.timeout(requestTimeoutMs)].filter(Boolean);
    attemptSignal = attemptSignals.length > 1 ? AbortSignal.any(attemptSignals) : attemptSignals[0];
    try {
      response = await quotaFetch(urlCheck.url.toString(), {
        quotaProvider: { ...provider, api_key: apiKey },
        quotaKey: apiKey,
        quotaObserveParsedStream: isStream,
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal: attemptSignal,
        redirect: 'manual'
      });
    } catch (fetchErr) {
      if (streamAbortController?.signal.aborted) {
        lastErrText = '流式请求超时或已取消';
        lastStatus = 504;
        response = null;
        break;
      }
      if (signal?.aborted) {
        clearStreamTimeout();
        throw fetchErr;
      }
      lastErrText = fetchErr.message || 'fetch failed';
      lastStatus = 502;
      response = null;
      if (ki < keyAttempts.length - 1) {
        Logger.warn(`[Playground] Key ${ki + 1}/${keyAttempts.length} 请求失败，切换下一 Key: ${lastErrText}`);
        continue;
      }
      clearStreamTimeout();
      recordModelCall(upstreamModel, false);
      recordLiveCallTest(upstreamModel, { ok: false, error: fetchErr.message });
      fetchErr.playgroundRecorded = true;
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
    clearStreamTimeout();
    if (streamAbortController?.signal.aborted && isStream) lastStatus = 504;
    Logger.error(`[Playground] 上游错误: provider=${provider.id}, url=${url}, status=${lastStatus}, body=${String(lastErrText).substring(0, 500)}`);
    recordModelCall(upstreamModel, false);
    recordLiveCallTest(upstreamModel, { ok: false, error: `HTTP ${lastStatus}` });
    throw coreError(lastStatus || 502, `上游服务错误 (${lastStatus})`, {
      detail: String(lastErrText).substring(0, 500),
      upstreamHttpError: true,
      recorded: true
    });
  }

  if (isStream) {
    if (onStreamStart) await onStreamStart();
    Logger.stream(`[Playground] SSE 头已发送, 开始流式传输: provider=${provider.id}, model=${upstreamModel}, url=${url}, format=${provider.format}`);
    const streamStartTime = Date.now();

    const reader = response.body.getReader();
    const readSseChunk = createPlaygroundSseReader(provider.format, modelIdentity, response.observeQuotaFrame);
    const streamSignal = attemptSignal;
    const cleanup = createStreamReaderCleanup(reader);
    const onAbort = () => cleanup.interrupt(streamSignal.reason);
    if (streamSignal.aborted) onAbort();
    else streamSignal.addEventListener('abort', onAbort, { once: true });
    const assertActive = () => {
      if (signal?.aborted) signal.throwIfAborted?.();
      if (streamSignal.aborted) throw streamSignal.reason || Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    };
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
    const isClientDisconnected = () => Boolean(signal?.aborted);
    const upstream = {
      isDisconnected: isClientDisconnected,
      assertConnected: assertActive,
      async write(delta) {
        assertActive();
        await onDelta?.(delta);
        assertActive();
      }
    };

    try {
      while (true) {
        upstream.assertConnected();
        const { done, value } = await reader.read();
        upstream.assertConnected();
        if (!done && !firstChunkTime) {
          firstChunkTime = Date.now();
          Logger.stream(`[Playground] 收到首个上游chunk: 等待耗时=${firstChunkTime - streamStartTime}ms, chunk大小=${value.length}bytes`);
        }
        if (!done) chunkCount += 1;

        for (const frame of readSseChunk(value, done)) {
          upstream.assertConnected();
          sseFrameCount += 1;
          if (frame.kind === 'done') {
            Logger.stream('[Playground] 收到上游完成事件');
            streamCompleted = true;
            break;
          }
          const { parsed } = frame;
          let delta;
          if (provider.format === 'anthropic') {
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
            if (parsed.usage) mergeOpenAIUsageSnapshot(lastUsage ||= {}, parsed.usage);
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (content || reasoning) {
              delta = {};
              if (content) delta.content = content;
              if (reasoning) delta.reasoning_content = reasoning;
            }
          }
          if (delta) await upstream.write(delta);
        }
        if (done || streamCompleted) break;
      }
    } catch (err) {
      if (isClientDisconnected()) {
        Logger.stream(`[Playground] 客户端已断开: provider=${provider.id}, model=${upstreamModel}, 已接收 ${chunkCount} 个chunk, ${sseFrameCount} 帧SSE`);
      } else if (timeoutAborted || err?.name === 'TimeoutError') {
        timeoutAborted = true;
        Logger.error(`[Playground] 流式超时 (${streamTimeoutMs}ms): url=${url}, model=${upstreamModel}, 已接收 ${chunkCount} chunks`);
      } else {
        streamFailed = true;
        Logger.error(`[Playground] 流式读取错误: ${err.message}, chunkCount=${chunkCount}`);
      }
    } finally {
      streamSignal.removeEventListener('abort', onAbort);
      if (signal?.aborted) cleanup.interrupt(signal.reason);
      if (!isClientDisconnected()) {
        void response.finishQuotaAttempt?.(streamCompleted && !streamFailed);
      }
      await cleanup.close().catch(() => {});
      clearStreamTimeout();
    }

    const clientDisconnected = isClientDisconnected();
    modelIdentity.finish();
    let status;
    if (clientDisconnected) status = 'aborted';
    else if (timeoutAborted) status = 'timeout';
    else if (streamFailed || !streamCompleted) status = 'failed';
    else status = 'completed';

    if (status !== 'completed') {
      recordModelCall(upstreamModel, false);
      recordLiveCallTest(upstreamModel, {
        ok: false,
        error: clientDisconnected ? 'client disconnected' : timeoutAborted ? 'upstream timeout' : 'upstream stream error'
      });
      return {
        stream: true, status, content: totalContent, reasoning: totalReasoning,
        normalized: null, finishReason, identity: modelIdentity.snapshot(), provider: provider.id, model: upstreamModel
      };
    }

    const normalized = provider.format === 'anthropic'
      ? normalizeUsageTokens(anthropicUsage, 'anthropic')
      : normalizeUsageTokens(lastUsage, 'openai');
    Logger.stream(`[Playground] 流式传输统计: chunkCount=${chunkCount}, sseFrameCount=${sseFrameCount}, contentLength=${totalContent.length}, reasoningLength=${totalReasoning.length}, 首chunk耗时=${firstChunkTime ? firstChunkTime - streamStartTime : '-'}ms`);
    Logger.info(`[Playground] 流式完成: model=${upstreamModel}, promptTokens=${normalized.promptTokens}, completionTokens=${normalized.completionTokens}`);
    recordModelCall(upstreamModel, true);
    recordLiveCallTest(upstreamModel, {
      ok: true,
      latency_ms: typeof streamStartTime === 'number' ? Date.now() - streamStartTime : undefined,
      promptTokens: normalized?.promptTokens,
      completionTokens: normalized?.completionTokens
    });
    return {
      stream: true, status: 'completed', content: totalContent, reasoning: totalReasoning,
      normalized, finishReason, identity: modelIdentity.snapshot(), provider: provider.id, model: upstreamModel,
      chunkCount, sseFrameCount, firstChunkTime
    };
  }

  // 非流式
  clearStreamTimeout();
  let data;
  try {
    data = await response.json();
  } catch (parseErr) {
    recordModelCall(upstreamModel, false);
    recordLiveCallTest(upstreamModel, { ok: false, error: parseErr.message });
    parseErr.playgroundRecorded = true;
    throw parseErr;
  }
  modelIdentity.observe(data);
  modelIdentity.finish();

  let normalized;
  if (provider.format === 'anthropic') {
    normalized = normalizeUsageTokens(data.usage, 'anthropic');
  } else {
    normalized = normalizeUsageTokens(data.usage, 'openai');
  }
  const responseContent = data.choices?.[0]?.message?.content || data.content?.[0]?.text || null;
  const reasoningContent = data.choices?.[0]?.message?.reasoning_content || data.choices?.[0]?.message?.reasoning || null;
  const finishReason = data.choices?.[0]?.finish_reason || data.stop_reason || null;
  Logger.info(`[Playground] 非流式完成: model=${upstreamModel}, promptTokens=${normalized.promptTokens}, completionTokens=${normalized.completionTokens}, totalTokens=${(normalized.promptTokens || 0) + (normalized.completionTokens || 0)}`);
  recordModelCall(upstreamModel, true);
  recordLiveCallTest(upstreamModel, {
    ok: true,
    promptTokens: normalized?.promptTokens,
    completionTokens: normalized?.completionTokens
  });
  return {
    stream: false, status: 'completed', data, replyFormat: provider.format,
    content: responseContent, reasoning: reasoningContent, normalized, finishReason,
    identity: modelIdentity.snapshot(), provider: provider.id, model: upstreamModel
  };
}

module.exports = { streamChatReply, resolvePlaygroundKeyAttempts, UPSTREAM_TIMEOUT, UPSTREAM_STREAM_TIMEOUT };
