'use strict';

const Logger = require('../logger');
const { withSynthesisStream } = require('./synthesis-upstream');
const { billingAttempt } = require('./billing');
const { createUpstreamSSEChunkReader } = require('../protocol/sse');
const { finalizeStreamSignature } = require('../utils/api-signature');
const { normalizeUsageTokens, mergeAnthropicUsageSnapshot, mergeOpenAIUsageFrame } = require('../utils/token-normalize');
const {
  ensureChatCompletionChunk,
  buildChatCompletionChunk,
  getOrCreateStreamMeta
} = require('../utils/openai-response-normalize');

async function injectFusionSignature(res, { format, model, usage, hasTextContent, hasToolCalls, finishReason, emitText, requestBody, isClosed }) {
  const req = res?.req;
  if (!req || isClosed()) return;
  try {
    await finalizeStreamSignature(req, { model, normalized: usage }, {
      format,
      requestBody: requestBody || req.body,
      hasTextContent,
      hasToolCalls,
      finishReason,
      stopReason: format === 'anthropic' ? finishReason : undefined,
      // 构建签名可能异步查询数据库；投放时必须再次确认连接和上游状态。
      emitText: text => {
        if (!isClosed()) return emitText(text);
      }
    });
  } catch (e) {
    Logger.warn(`[Fusion] 签名生成失败: ${e.message}`);
  }
}

async function* readFusionStreamEvents(reader, client) {
  const readChunk = createUpstreamSSEChunkReader(frame => {
    if (frame.event === 'error') throw new Error('上游流报告错误事件');
    if (frame.done) return { value: { done: true } };
    const parsed = JSON.parse(frame.data);
    client.observeQuotaFrame?.(parsed, frame.length);
    return { value: { parsed } };
  }, {
    includeFrameLength: Boolean(client.observeQuotaFrame),
    onUnknownField() { throw new Error('无效的上游 SSE 行'); },
    acceptEventOnly: event => event === 'error'
  });
  while (!client.isClosed()) {
    client.assertConnected();
    const { done, value } = await reader.read();
    client.assertConnected();
    for (const frame of readChunk(value, done)) {
      yield frame;
      client.assertConnected();
    }
    if (done) return;
  }
}

function requireSynthesisTerminal(client, completed) {
  client.assertConnected();
  if (!completed) {
    throw Object.assign(new Error('Upstream stream ended without a completion event'), { code: 'upstream_stream_incomplete' });
  }
}

async function consumeOpenAISynthesis(reader, client, emitChunk) {
  let totalContent = '';
  let lastUsage = null;
  let cumulativeUsage;
  let hasToolCalls = false;
  let finishReason = null;
  let sawDone = false;
  let chunkCount = 0;

  for await (const { parsed, done } of readFusionStreamEvents(reader, client)) {
    chunkCount++;
    if (done) {
      if (sawDone) throw new Error('重复的 OpenAI DONE');
      sawDone = true;
      continue;
    }
    if (parsed?.error) throw new Error('上游 OpenAI 错误事件');
    if (!Array.isArray(parsed?.choices) || parsed.choices.length > 1) throw new Error('无效的 Fusion OpenAI choices');
    if (sawDone || (finishReason != null && parsed.choices.length)) throw new Error('OpenAI 终止后仍有正文');
    const choice = parsed.choices[0];
    const delta = choice?.delta;
    const afterFinish = finishReason != null;
    if (choice?.finish_reason != null) finishReason = choice.finish_reason;
    if (typeof delta?.content === 'string') totalContent += delta.content;
    if (delta?.tool_calls?.length || delta?.function_call) hasToolCalls = true;
    if (parsed.usage) lastUsage = parsed.usage;
    if (parsed.usage || parsed.choices?.some(choice => choice?.usage) || parsed.timings) {
      mergeOpenAIUsageFrame(cumulativeUsage ||= {}, parsed);
    }
    await emitChunk(parsed, choice, afterFinish);
  }

  const completed = sawDone || finishReason != null;
  requireSynthesisTerminal(client, completed);
  await client.completeUpstream();
  return {
    totalContent, lastUsage, hasToolCalls, finishReason, chunkCount,
    completed,
    usage: normalizeUsageTokens(cumulativeUsage)
  };
}

async function streamSynthesisAsOpenAI(format, baseUrl, provider, model, messages, res, options) {
  const startTime = Date.now();
  return withSynthesisStream(format, baseUrl, provider, model, messages, res, options, async (reader, client, quotaAttempt) => {
    let terminalChunk = null;
    const streamMeta = getOrCreateStreamMeta(res, { model: model || 'fusion', prefix: 'chatcmpl-fusion' });
    const streamNormLog = { logged: false };
    const { isClosed, write } = client;
    const writeChunk = chunk => write(`data: ${JSON.stringify(chunk)}\n\n`);
    const buildChunk = fields => buildChatCompletionChunk({ ...streamMeta, ...fields });
    const emitText = text => writeChunk(buildChunk({ delta: { content: text } }));

    const emitOpenAIChunk = async (parsed, choice, afterFinish) => {
      if (afterFinish || (!choice && parsed.usage)) return;
      const normalized = ensureChatCompletionChunk(parsed, {
        id: streamMeta.id,
        created: streamMeta.created,
        model: streamMeta.model,
        logPrefix: 'Synthesizer/OpenAI',
        logOnceRef: streamNormLog
      });
      // 只在最终发送一次上游 usage；正文/finish 同帧 usage 也不能被重复统计。
      delete normalized.usage;
      if (choice?.finish_reason != null) {
        // 正文与 finish 可在同一帧，拆开后只暂存结束标记，签名须先于它。
        if (choice.delta && Object.keys(choice.delta).length) {
          await writeChunk({ ...normalized, choices: [{ ...normalized.choices[0], finish_reason: null }] });
        }
        terminalChunk = { ...normalized, choices: [{ ...normalized.choices[0], delta: {} }] };
      } else {
        await writeChunk(normalized);
      }
    };

    const native = format === 'openai';
    const summary = native
      ? await consumeOpenAISynthesis(reader, client, emitOpenAIChunk)
      : await consumeAnthropicSynthesis(reader, client, {
        emitText,
        emitThinking: text => writeChunk(buildChunk({ delta: { reasoning_content: text } }))
      });
    const { totalContent, hasToolCalls, completed, usage } = summary;
    const result = { content: totalContent, usage, model_id: model, latency: Date.now() - startTime, [billingAttempt]: quotaAttempt };
    if (completed && !isClosed()) {
      await options.beforeSuccess?.(result);
      client.assertConnected();
      let { finishReason, lastUsage } = summary;
      if (!native) {
        finishReason = openAIFinishReason(summary.stopReason);
        terminalChunk = buildChunk({ finish_reason: finishReason });
        lastUsage = {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.totalTokens,
          prompt_tokens_details: {
            cached_tokens: usage.cachedTokens || 0,
            ...(usage.cacheCreationTokens ? { cache_creation_tokens: usage.cacheCreationTokens } : {})
          }
        };
      }
      await injectFusionSignature(res, {
        format: 'openai',
        model: native ? streamMeta.model : model,
        usage,
        hasTextContent: totalContent.length > 0,
        hasToolCalls,
        finishReason,
        requestBody: { ...res.req?.body, response_format: options.response_format || res.req?.body?.response_format },
        isClosed,
        emitText
      });
      if (terminalChunk) await writeChunk(terminalChunk);
      if (lastUsage) await writeChunk(buildChunk({ choices: [], usage: lastUsage }));
      await write('data: [DONE]\n\n');
    }
    client.assertConnected();
    res.end();
    const latency = Date.now() - startTime;
    Logger.info(`[Synthesizer] ${format}->OpenAI 流式完成: latency=${latency}ms, content_length=${totalContent.length}, stream_id=${streamMeta.id}`);
    return result;
  });
}

function openAIFinishReason(stopReason) {
  if (stopReason === 'tool_use') return 'tool_calls';
  if (stopReason === 'max_tokens') return 'length';
  return 'stop';
}

async function streamSynthesisAsAnthropic(format, baseUrl, provider, model, messages, res, options) {
  const blockIndex = 0;
  const startTime = Date.now();
  return withSynthesisStream(format, baseUrl, provider, model, messages, res, options, async (reader, client, quotaAttempt) => {
    const { isClosed, write } = client;

    const writeEvent = obj => write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
    const emitText = text => writeEvent({ type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text } });
    // 发送 Anthropic 流式结束事件：关闭 index 0 的 text block + message 终止事件
    const summary = format === 'anthropic'
      ? await consumeAnthropicSynthesis(reader, client, { emitText })
      : await consumeOpenAISynthesis(reader, client, (_chunk, choice) => {
        const text = choice?.delta?.content;
        if (typeof text === 'string') return emitText(text);
      });
    const { totalContent, usage, hasToolCalls, completed, chunkCount } = summary;
    const result = { content: totalContent, usage, model_id: model, latency: Date.now() - startTime, [billingAttempt]: quotaAttempt };
    if (completed && !isClosed()) {
      await options.beforeSuccess?.(result);
      client.assertConnected();
      const stopReason = format === 'anthropic' ? summary.stopReason : anthropicStopReason(summary.finishReason);
      await injectFusionSignature(res, {
        format: 'anthropic',
        model,
        usage,
        hasTextContent: totalContent.length > 0,
        hasToolCalls,
        finishReason: stopReason,
        requestBody: { ...res.req?.body, response_format: options.response_format || res.req?.body?.response_format },
        isClosed,
        emitText
      });
      await writeEvent({ type: 'content_block_stop', index: blockIndex });
      await writeEvent({
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: {
          input_tokens: Math.max(0, (usage.promptTokens || 0) - (usage.cachedTokens || 0) - (usage.cacheCreationTokens || 0)),
          output_tokens: usage.completionTokens,
          cache_read_input_tokens: usage.cachedTokens || 0,
          cache_creation_input_tokens: usage.cacheCreationTokens || 0
        }
      });
      await writeEvent({ type: 'message_stop' });
    }
    client.assertConnected();
    res.end();
    const latency = Date.now() - startTime;
    Logger.info(`[Synthesizer] ${format}->Anthropic 流式完成: latency=${latency}ms, chunks=${chunkCount}, content_length=${totalContent.length}`);
    return result;
  });
}

function anthropicStopReason(finishReason) {
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
  return 'end_turn';
}

async function consumeAnthropicSynthesis(reader, client, { emitText, emitThinking }) {
  let totalContent = '';
  const rawUsage = {};
  let chunkCount = 0;
  let hasToolCalls = false;
  let sawStop = false;
  let stopReason = null;
  let currentBlockType = null;
  let currentBlockIndex = null;
  for await (const { parsed, done } of readFusionStreamEvents(reader, client)) {
    chunkCount++;
    if (done || parsed?.type === 'error' || parsed?.error) throw new Error('上游 Anthropic 错误事件');
    if (parsed.type === 'ping') continue;
    if (sawStop) throw new Error('Anthropic message_stop 后仍有数据');
    if (stopReason && parsed.type !== 'message_stop' && parsed.type !== 'message_delta') throw new Error('Anthropic message_delta 后仍有正文');
    if (parsed.type === 'message_start') {
      mergeAnthropicUsageSnapshot(rawUsage, parsed.message?.usage);
    } else if (parsed.type === 'content_block_start') {
      if (currentBlockType !== null) throw new Error('Anthropic block 尚未关闭');
      currentBlockType = parsed.content_block?.type || null;
      currentBlockIndex = parsed.index;
      if (currentBlockType === 'tool_use') hasToolCalls = true;
      const text = parsed.content_block?.text;
      if (currentBlockType === 'text' && typeof text === 'string' && text.length) {
        totalContent += text;
        await emitText(text);
      }
    } else if (parsed.type === 'content_block_delta') {
      if (!currentBlockType || parsed.index !== currentBlockIndex) throw new Error('Anthropic delta 无对应 block');
      if (currentBlockType === 'text' && parsed.delta?.type === 'text_delta') {
        const text = parsed.delta.text || '';
        totalContent += text;
        await emitText(text);
      } else if (currentBlockType === 'thinking' && parsed.delta?.type === 'thinking_delta' && emitThinking) {
        await emitThinking(parsed.delta.thinking);
      }
    } else if (parsed.type === 'content_block_stop') {
      if (!currentBlockType || parsed.index !== currentBlockIndex) throw new Error('Anthropic stop 无对应 block');
      currentBlockType = null;
      currentBlockIndex = null;
    } else if (parsed.type === 'message_delta') {
      if (currentBlockType) throw new Error('Anthropic message_delta 时 block 尚未关闭');
      mergeAnthropicUsageSnapshot(rawUsage, parsed.usage);
      if (parsed.delta?.stop_reason) stopReason = parsed.delta.stop_reason;
    } else if (parsed.type === 'message_stop') {
      if (currentBlockType) throw new Error('Anthropic message_stop 时 block 尚未关闭');
      sawStop = true;
    }
  }

  const completed = sawStop && Boolean(stopReason);
  requireSynthesisTerminal(client, completed);
  await client.completeUpstream();
  return {
    totalContent,
    usage: normalizeUsageTokens(rawUsage, 'anthropic'),
    chunkCount,
    hasToolCalls,
    completed,
    stopReason
  };
}

function streamSynthesis(clientFormat, upstreamFormat, baseUrl, provider, model, messages, res, options = {}) {
  const relay = clientFormat === 'anthropic' ? streamSynthesisAsAnthropic : streamSynthesisAsOpenAI;
  return relay(upstreamFormat, baseUrl, provider, model, messages, res, options);
}

module.exports = { streamSynthesis };
