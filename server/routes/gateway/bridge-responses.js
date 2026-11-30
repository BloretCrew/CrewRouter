'use strict';

// 网关实现：streamOpenAIAsResponses, streamAnthropicAsResponses, proxyOpenAIForResponses, proxyAnthropicForResponses

const Logger = require('../../logger');
const { normalizeUsageTokens } = require('../../utils/token-normalize');
const {
  scrubInjectedEcho,
  scrubOpenAiChatCompletion,
  scrubAnthropicResponse,
  scrubResponsesApiResult,
} = require('../../utils/inject-prompt-scrub');
const {
  resolveSignatureConfig,
  preloadSignatureData,
  finalizeJsonSignature,
  finalizeStreamSignature
} = require('../../utils/api-signature');
const proxyPool = require('../../proxy-pool');
const pluginHooks = require('../../plugins/hooks');
const wireShapes = require('../../protocol/wire-shapes');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  markActiveFirstByte,
  markActiveToken,
  usageMetricPlaceholders,
  usageMetricValues,
  forwardUpstreamHeaders,
} = require('../../utils/request-metrics');
const { mediaPlaceholder } = require('../../protocol/helpers');
const { cleanBaseUrl, upstreamUrl } = require('../../utils/url-validator');

const { buildUpstreamHeaders } = require('./auth');
const { affinityKeyForRequest } = require('./cache-control');
const { safeParseJson } = require('./errors');
const { convertOpenAIContentToAnthropic, normalizeMessageRole } = require('./formats-messages');
const { convertChatCompletionToResponse } = require('./formats-responses');
const { MAX_UPSTREAM_ATTEMPTS, UPSTREAM_TIMEOUT, fetchWithProxyRetry, forwardUpstreamRetryAfter, readUpstreamErrorBody, respondProxyError } = require('./upstream');

// 流式代理 OpenAI 上游，输出 Responses API SSE 事件
async function streamOpenAIAsResponses(reader, decoder, res, req, respId, model, body, writeWithDrain, waitForDrain, signatureMeta = {}) {
  let buffer = '';
  let totalContent = '';
  let lastUsage = null;
  let chunkCount = 0;
  let sseLineCount = 0;
  let jsonParseErrors = 0;
  let firstChunkTime = null;
  let clientDisconnected = false;
  let gotDone = false;
  const startTime = Date.now();
  let textStarted = false;
  let textDone = false;
  let textOutputIndex = 0;
  let hasToolCalls = false;
  let nextOutputIndex = 0;
  let sawReasoning = false;
  let reasoningDone = false;
  let reasoningIndex = null;
  let reasoningText = '';
  let rawFinish = null;
  const toolCalls = {};
  const outputItems = [];

  res.once?.('close', () => { clientDisconnected = true; });

  const emit = async (payload) => {
    await writeWithDrain(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const baseResponse = {
    id: respId, object: 'response', created_at: Math.floor(Date.now() / 1000),
    status: 'in_progress', error: null, incomplete_details: null,
    instructions: body.instructions || null, max_output_tokens: body.max_output_tokens || null,
    model, output: [], parallel_tool_calls: body.parallel_tool_calls !== false,
    previous_response_id: body.previous_response_id || null,
    reasoning: body.reasoning || { effort: null, summary: null },
    store: false, temperature: body.temperature ?? 1.0,
    text: body.text || { format: { type: 'text' } },
    tool_choice: body.tool_choice || 'auto', tools: body.tools || [],
    top_p: body.top_p ?? 1.0, truncation: body.truncation || 'disabled',
    usage: null, user: body.user || null, metadata: body.metadata || {}
  };
  await emit({ type: 'response.created', response: baseResponse });
  await emit({ type: 'response.in_progress', response: baseResponse });

  const closeReasoning = async () => {
    if (!sawReasoning || reasoningDone) return;
    reasoningDone = true;
    for (const event of wireShapes.reasoningDoneEvents(`rs_${respId}`, reasoningIndex, reasoningText)) await emit(event);
    outputItems.push({ index: reasoningIndex, item: wireShapes.reasoningItem(`rs_${respId}`, reasoningText) });
  };

  const closeText = async () => {
    if (!textStarted || textDone) return;
    textDone = true;
    const item = { id: `msg_${respId}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: totalContent, annotations: [] }] };
    outputItems.push({ index: textOutputIndex, item });
    await emit({ type: 'response.output_text.done', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, text: totalContent });
    await emit({ type: 'response.content_part.done', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, part: { type: 'output_text', text: totalContent, annotations: [] } });
    await emit({ type: 'response.output_item.done', output_index: textOutputIndex, item });
  };

  const handleParsed = async (parsed) => {
    if (parsed.error || parsed.type === 'error') {
      const failure = new Error('Upstream stream reported an error');
      failure.code = 'upstream_stream_error';
      throw failure;
    }
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason) rawFinish = choice.finish_reason;
    if (parsed.usage) lastUsage = parsed.usage;
    const delta = choice?.delta;
    if (!delta) return;
    // OpenAI 兼容上游有时把 content 返回为多模态数组；目标 Responses 只能表达文本，
    // 图片降级为占位符，避免把数组直接拼进 output_text。
    const deltaContent = Array.isArray(delta.content)
      ? delta.content.map(part => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text') return part.text || '';
        if (part?.type === 'image_url' || part?.type === 'image' || part?.type === 'media') {
          return mediaPlaceholder(part.type === 'image_url' ? { type: 'image', source: part.image_url } : part);
        }
        return '';
      }).join('')
      : delta.content;
    if (deltaContent || delta.reasoning_content || (Array.isArray(delta.tool_calls) && delta.tool_calls.length)) {
      markActiveToken(req, deltaContent ? 'content' : (delta.reasoning_content ? 'reasoning' : 'tool'));
    }

    if (delta.reasoning_content) {
      if (!sawReasoning) {
        sawReasoning = true;
        reasoningIndex = nextOutputIndex++;
        await emit(wireShapes.reasoningAddedEvent(`rs_${respId}`, reasoningIndex));
      }
      if (!reasoningDone) {
        reasoningText += delta.reasoning_content;
        await emit(wireShapes.reasoningDeltaEvent(`rs_${respId}`, reasoningIndex, delta.reasoning_content));
      }
    }

    if (deltaContent && !textDone) {
      if (!textStarted) {
        await closeReasoning();
        textStarted = true;
        textOutputIndex = sawReasoning ? nextOutputIndex++ : 0;
        if (!sawReasoning) nextOutputIndex = Math.max(nextOutputIndex, textOutputIndex + 1);
        await emit({ type: 'response.output_item.added', output_index: textOutputIndex, item: { id: `msg_${respId}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
        await emit({ type: 'response.content_part.added', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      }
      totalContent += deltaContent;
      let deltaText = deltaContent;
      if (pluginHooks.hasSubscribers('gateway:responseChunk')) {
        const out = await pluginHooks.maybeRewriteChunk(deltaText, { model, requestType: 'Responses/OpenAI', affinityKey: affinityKeyForRequest(req, req.body) });
        if (out === null) return;
        if (typeof out === 'string') {
          totalContent = totalContent.slice(0, totalContent.length - deltaText.length) + out;
          deltaText = out;
        }
      }
      await emit({ type: 'response.output_text.delta', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, delta: deltaText });
    }

    if (delta.tool_calls) {
      hasToolCalls = true;
      await closeReasoning();
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        if (!toolCalls[idx]) toolCalls[idx] = { id: '', name: '', arguments: '' };
        if (tc.id) toolCalls[idx].id = tc.id;
        if (tc.function?.name) toolCalls[idx].name = wireShapes.mergeToolName(toolCalls[idx].name, tc.function.name);
        if (tc.function?.arguments) toolCalls[idx].arguments += tc.function.arguments;
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || clientDisconnected) break;
      if (!firstChunkTime) { firstChunkTime = Date.now(); markActiveFirstByte(req); }
      chunkCount++;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        sseLineCount++;
        const data = line.slice(6).trim();
        if (data === '[DONE]') { gotDone = true; continue; }
        try {
          await handleParsed(JSON.parse(data));
        } catch (e) {
          if (e?.name !== 'SyntaxError') throw e;
          jsonParseErrors++;
        }
      }
    }

    if (buffer.trim() && !clientDisconnected) {
      const lines = buffer.split('\n');
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') { gotDone = true; continue; }
        try {
          await handleParsed(JSON.parse(data));
        } catch (e) {
          if (e?.name !== 'SyntaxError') throw e;
          jsonParseErrors++;
        }
      }
    }
    if (!gotDone && !clientDisconnected) {
      const failure = new Error('Upstream stream ended without a completion event');
      failure.code = 'upstream_stream_incomplete';
      throw failure;
    }
  } catch (err) {
    if (err.name !== 'AbortError' && err.name !== 'TimeoutError' && !clientDisconnected) {
      Logger.error(`[Responses/OpenAI] 流式读取错误: model=${model}, error=${err.message}`);
    }
    throw err;
  } finally {
    await reader.cancel?.().catch(() => {});
    reader.releaseLock?.();
  }

  await closeReasoning();
  const recordedContent = totalContent;
  try {
    await finalizeStreamSignature(req, {
      model,
      normalized: normalizeUsageTokens(lastUsage, 'openai'),
      ...signatureMeta
    }, {
      format: 'responses',
      requestBody: body,
      hasTextContent: totalContent.length > 0,
      hasToolCalls,
      finishReason: rawFinish,
      emitText: async text => {
        totalContent += text;
        await emit({ type: 'response.output_text.delta', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, delta: text });
      }
    });
  } catch (e) {
    Logger.warn(`[Responses/OpenAI] 签名生成失败: ${e.message}`);
  }
  await closeText();

  const toolCatalog = wireShapes.createResponsesToolCatalog(wireShapes.collectResponsesTools(body));
  const toolCallIndices = Object.keys(toolCalls).map(Number).sort((a, b) => a - b);
  const pendingTools = [];
  for (const idx of toolCallIndices) {
    const tc = toolCalls[idx];
    if (!tc.name) continue;
    pendingTools.push({ tc, idx });
  }
  const terminal = wireShapes.responsesTerminal(rawFinish, pendingTools.length > 0);
  const truncated = terminal.status === 'incomplete';
  for (const { tc, idx } of pendingTools) {
    const outputIdx = nextOutputIndex++;
    const built = wireShapes.responsesToolWire({
      name: tc.name,
      arguments: tc.arguments,
      callId: tc.id,
      respId,
      index: idx,
      truncated,
      catalog: toolCatalog,
      outputIndex: outputIdx
    });
    for (const event of built.events) await emit(event);
    outputItems.push({ index: outputIdx, item: built.item });
  }
  const emittedTools = pendingTools.length;

  const finalOutput = outputItems.sort((a, b) => a.index - b.index).map(entry => entry.item);
  const normalized = normalizeUsageTokens(lastUsage, 'openai');
  const completedResponse = {
    ...baseResponse,
    status: terminal.status,
    incomplete_details: terminal.incomplete_details,
    output: finalOutput,
    usage: wireShapes.responsesUsage(lastUsage, normalized),
    output_text: totalContent
  };
  await emit({ type: terminal.event, response: completedResponse });

  const latency = Date.now() - startTime;
  Logger.info(`[Responses/OpenAI] 流式完成: model=${model}, latency=${latency}ms, content=${totalContent.length}, chunks=${chunkCount}, tools=${emittedTools}`);
  return { ...normalized, content: recordedContent };
}

// 流式代理 Anthropic 上游，输出 Responses API SSE 事件
async function streamAnthropicAsResponses(reader, decoder, res, req, respId, model, body, writeWithDrain, waitForDrain, signatureMeta = {}) {
  let buffer = '';
  let totalContent = '';
  let anthropicUsage = { input_tokens: 0 };
  let completionTokens = 0;
  let currentBlockType = null;
  const toolUseBlocks = [];
  let currentToolIndex = -1;
  let chunkCount = 0;
  let sseLineCount = 0;
  let jsonParseErrors = 0;
  let firstChunkTime = null;
  let clientDisconnected = false;
  let gotDone = false;
  const startTime = Date.now();
  let textStarted = false;
  let textDone = false;
  let textOutputIndex = null;
  let nextOutputIndex = 0;
  let reasoningIndex = null;
  let reasoningText = '';
  let reasoningOpen = false;
  let stopReason = null;
  const outputItems = [];

  res.once?.('close', () => { clientDisconnected = true; });

  const emit = async (payload) => {
    await writeWithDrain(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const baseResponse = {
    id: respId, object: 'response', created_at: Math.floor(Date.now() / 1000),
    status: 'in_progress', error: null, incomplete_details: null,
    instructions: body.instructions || null, max_output_tokens: body.max_output_tokens || null,
    model, output: [], parallel_tool_calls: body.parallel_tool_calls !== false,
    previous_response_id: body.previous_response_id || null,
    reasoning: body.reasoning || { effort: null, summary: null },
    store: false, temperature: body.temperature ?? 1.0,
    text: body.text || { format: { type: 'text' } },
    tool_choice: body.tool_choice || 'auto', tools: body.tools || [],
    top_p: body.top_p ?? 1.0, truncation: body.truncation || 'disabled',
    usage: null, user: body.user || null, metadata: body.metadata || {}
  };
  await emit({ type: 'response.created', response: baseResponse });
  await emit({ type: 'response.in_progress', response: baseResponse });

  const closeText = async () => {
    if (!textStarted || textDone) return;
    textDone = true;
    const item = { id: `msg_${respId}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: totalContent, annotations: [] }] };
    outputItems.push({ index: textOutputIndex, item });
    await emit({ type: 'response.output_text.done', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, text: totalContent });
    await emit({ type: 'response.content_part.done', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, part: { type: 'output_text', text: totalContent, annotations: [] } });
    await emit({ type: 'response.output_item.done', output_index: textOutputIndex, item });
  };

  const handleParsed = async (parsed) => {
    // 思考签名与 redacted_thinking 在 Responses 形状里没有对应表示，丢弃即可；
    // thinking 明文仍会作为 reasoning summary 下发，不能因为签名中断整个流。
    if (parsed.error || parsed.type === 'error') {
      const failure = new Error('Upstream stream reported an error');
      failure.code = 'upstream_stream_error';
      throw failure;
    }

    if (parsed.type === 'content_block_start') {
      currentBlockType = parsed.content_block?.type || null;
      if (currentBlockType === 'tool_use') {
        currentToolIndex = toolUseBlocks.length;
        toolUseBlocks.push({ id: parsed.content_block.id, name: parsed.content_block.name, arguments: '' });
        markActiveToken(req, 'tool');
      } else if (currentBlockType === 'image') {
        // Responses 的 assistant 输出没有标准图片内容，降级为文本占位符。
        if (!textStarted) {
          textStarted = true;
          textOutputIndex = nextOutputIndex++;
          await emit({ type: 'response.output_item.added', output_index: textOutputIndex, item: { id: `msg_${respId}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
          await emit({ type: 'response.content_part.added', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
        }
        const placeholder = mediaPlaceholder({ type: 'image', source: parsed.content_block?.source });
        totalContent += placeholder;
        await emit({ type: 'response.output_text.delta', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, delta: placeholder });
      }
    } else if (parsed.type === 'content_block_delta') {
      if (currentBlockType === 'text' && parsed.delta?.text) {
        markActiveToken(req, 'content');
        if (!textStarted) {
          textStarted = true;
          textOutputIndex = nextOutputIndex++;
          await emit({ type: 'response.output_item.added', output_index: textOutputIndex, item: { id: `msg_${respId}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
          await emit({ type: 'response.content_part.added', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
        }
        totalContent += parsed.delta.text;
        let deltaTextA = parsed.delta.text;
        if (pluginHooks.hasSubscribers('gateway:responseChunk')) {
          const out = await pluginHooks.maybeRewriteChunk(deltaTextA, { model, requestType: 'Responses/Anthropic', affinityKey: affinityKeyForRequest(req, req.body) });
          if (out === null) return;
          if (typeof out === 'string') {
            totalContent = totalContent.slice(0, totalContent.length - deltaTextA.length) + out;
            deltaTextA = out;
          }
        }
        await emit({ type: 'response.output_text.delta', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, delta: deltaTextA });
      } else if (currentBlockType === 'thinking' && parsed.delta?.thinking) {
        markActiveToken(req, 'reasoning');
        if (reasoningIndex === null) {
          reasoningIndex = nextOutputIndex++;
          reasoningOpen = true;
          await emit(wireShapes.reasoningAddedEvent(`rs_${respId}`, reasoningIndex));
        }
        reasoningText += parsed.delta.thinking;
        await emit(wireShapes.reasoningDeltaEvent(`rs_${respId}`, reasoningIndex, parsed.delta.thinking));
      } else if (currentBlockType === 'tool_use' && parsed.delta?.type === 'input_json_delta') {
        if (currentToolIndex >= 0 && toolUseBlocks[currentToolIndex]) {
          toolUseBlocks[currentToolIndex].arguments += parsed.delta.partial_json || '';
        }
        if (parsed.delta.partial_json) markActiveToken(req, 'tool');
      }
    } else if (parsed.type === 'content_block_stop') {
      if (currentBlockType === 'thinking' && reasoningOpen) {
        reasoningOpen = false;
        for (const event of wireShapes.reasoningDoneEvents(`rs_${respId}`, reasoningIndex, reasoningText)) await emit(event);
        outputItems.push({ index: reasoningIndex, item: wireShapes.reasoningItem(`rs_${respId}`, reasoningText) });
      }
      currentBlockType = null;
    } else if (parsed.type === 'message_start' && parsed.message?.usage) {
      anthropicUsage = parsed.message.usage;
    } else if (parsed.type === 'message_delta') {
      if (parsed.usage) {
        if (parsed.usage.output_tokens != null) completionTokens = parsed.usage.output_tokens || 0;
        anthropicUsage = {
          ...anthropicUsage,
          ...parsed.usage,
          input_tokens: parsed.usage.input_tokens > 0 ? parsed.usage.input_tokens : anthropicUsage.input_tokens
        };
      }
      if (parsed.delta?.stop_reason) stopReason = parsed.delta.stop_reason;
    } else if (parsed.type === 'message_stop') {
      gotDone = true;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || clientDisconnected) break;
      if (!firstChunkTime) { firstChunkTime = Date.now(); markActiveFirstByte(req); }
      chunkCount++;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        sseLineCount++;
        const data = line.slice(6).trim();
        try {
          await handleParsed(JSON.parse(data));
        } catch (e) {
          if (e?.name !== 'SyntaxError') throw e;
          jsonParseErrors++;
        }
      }
    }

    if (buffer.trim() && !clientDisconnected) {
      const lines = buffer.split('\n');
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        try {
          await handleParsed(JSON.parse(data));
        } catch (e) {
          if (e?.name !== 'SyntaxError') throw e;
          jsonParseErrors++;
        }
      }
    }
    if (!gotDone && !clientDisconnected) {
      const failure = new Error('Upstream stream ended without a completion event');
      failure.code = 'upstream_stream_incomplete';
      throw failure;
    }
  } catch (err) {
    if (err.name !== 'AbortError' && err.name !== 'TimeoutError' && !clientDisconnected) {
      Logger.error(`[Responses/Anthropic] 流式读取错误: model=${model}, error=${err.message}`);
    }
    throw err;
  } finally {
    await reader.cancel?.().catch(() => {});
    reader.releaseLock?.();
  }

  if (reasoningOpen) {
    reasoningOpen = false;
    for (const event of wireShapes.reasoningDoneEvents(`rs_${respId}`, reasoningIndex, reasoningText)) await emit(event);
    outputItems.push({ index: reasoningIndex, item: wireShapes.reasoningItem(`rs_${respId}`, reasoningText) });
  }
  const recordedContent = totalContent;
  try {
    await finalizeStreamSignature(req, {
      model,
      normalized: normalizeUsageTokens({
        input_tokens: anthropicUsage.input_tokens || 0,
        output_tokens: completionTokens,
        cache_read_input_tokens: anthropicUsage.cache_read_input_tokens || 0,
        cache_creation_input_tokens: anthropicUsage.cache_creation_input_tokens || 0
      }, 'anthropic'),
      ...signatureMeta
    }, {
      format: 'responses',
      requestBody: body,
      hasTextContent: totalContent.length > 0,
      hasToolCalls: toolUseBlocks.length > 0,
      finishReason: stopReason,
      emitText: async text => {
        totalContent += text;
        await emit({ type: 'response.output_text.delta', item_id: `msg_${respId}`, output_index: textOutputIndex, content_index: 0, delta: text });
      }
    });
  } catch (e) {
    Logger.warn(`[Responses/Anthropic] 签名生成失败: ${e.message}`);
  }
  await closeText();

  const toolCatalog = wireShapes.createResponsesToolCatalog(wireShapes.collectResponsesTools(body));
  const pendingTools = toolUseBlocks.filter(tool => tool.name);
  const terminal = wireShapes.responsesTerminal(stopReason, pendingTools.length > 0);
  const truncated = terminal.status === 'incomplete';
  for (let index = 0; index < pendingTools.length; index++) {
    const tool = pendingTools[index];
    const outputIdx = nextOutputIndex++;
    const built = wireShapes.responsesToolWire({
      name: tool.name,
      arguments: tool.arguments,
      callId: tool.id,
      respId,
      index,
      truncated,
      catalog: toolCatalog,
      outputIndex: outputIdx
    });
    for (const event of built.events) await emit(event);
    outputItems.push({ index: outputIdx, item: built.item });
  }
  const emittedTools = pendingTools.length;

  const finalOutput = outputItems.sort((a, b) => a.index - b.index).map(entry => entry.item);
  const syntheticUsage = {
    input_tokens: anthropicUsage.input_tokens || 0, output_tokens: completionTokens,
    cache_read_input_tokens: anthropicUsage.cache_read_input_tokens || 0,
    cache_creation_input_tokens: anthropicUsage.cache_creation_input_tokens || 0
  };
  const normalized = normalizeUsageTokens(syntheticUsage, 'anthropic');
  const completedResponse = {
    ...baseResponse,
    status: terminal.status,
    incomplete_details: terminal.incomplete_details,
    output: finalOutput,
    usage: wireShapes.responsesUsage(syntheticUsage, normalized),
    output_text: totalContent
  };
  await emit({ type: terminal.event, response: completedResponse });

  const latency = Date.now() - startTime;
  Logger.info(`[Responses/Anthropic] 流式完成: model=${model}, latency=${latency}ms, content=${totalContent.length}, chunks=${chunkCount}, tools=${emittedTools}`);
  return { ...normalized, content: recordedContent };
}

async function proxyOpenAIForResponses(provider, model, chatBody, res, req, respId, body, options = {}) {
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const baseUrl = cleanBaseUrl(provider.base_url);
  const url = upstreamUrl(baseUrl, '/chat/completions');
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json'
  });
  if (provider.api_key) headers['Authorization'] = `Bearer ${provider.api_key}`;

  const startTime = Date.now();
  if (model === 'gpt-6-luna' && chatBody.tools?.length) {
    delete chatBody.reasoning_effort;
  }
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: false, model, providerId: provider.id, format: 'openai'
  });

  // 代理池支持
  const proxyInfo = await proxyPool.getProxyAgent(provider, affinityKeyForRequest(req, req.body));
  const proxyList = await proxyPool.getProxies(provider);
  const maxRetries = Math.min(MAX_UPSTREAM_ATTEMPTS, Math.max(proxyList.length || 1, 1));
  let currentProxyInfo = proxyInfo;

  Logger.info(`[Responses/OpenAI] 非流式请求: provider=${provider.id}(${provider.name}), model=${model}, proxy=${currentProxyInfo?.proxyUrl || 'none'}`);


  const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
    (proxyInfo) => ({
      url,
      method: 'POST', headers, body: JSON.stringify(chatBody),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT),
      agent: proxyInfo?.agent
    }),
    provider,
    currentProxyInfo,
    maxRetries,
    'Responses/OpenAI',
    { requestContext: req._upstreamAttemptContext, model, requestType: 'Responses/OpenAI', affinityKey: affinityKeyForRequest(req, req.body) }
  );
  currentProxyInfo = finalProxyInfo;

  const latency = Date.now() - startTime;

  if (!response.ok) {
    forwardUpstreamRetryAfter(res, response.status, response);
    const data = await readUpstreamErrorBody(response);
    Logger.error(`[Responses/OpenAI] 上游错误: provider=${provider.id}, status=${response.status}, latency=${latency}ms`);
    return respondProxyError(res, response.status, data, { suppressErrorResponse });
  }

  const data = await response.json();
  if (currentProxyInfo?.proxyId) {
    proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, latency);
  }

  const normalized = normalizeUsageTokens(data.usage, 'openai');
  let result = convertChatCompletionToResponse(data, respId, body);

  // 注入提示词回显净化：模型复述 system 注入块时，返回前剥离（仅启用注入的请求）
  if (req.apiUser?.injectPrompt) {
    scrubResponsesApiResult(result, req.apiUser.injectPrompt);
  }
  const recordedContent = result.output_text || '';
  if (data.service_tier) attempt.setServiceTier(data.service_tier);
  forwardUpstreamHeaders(res, response.headers);
  try {
    await finalizeJsonSignature(req, res, 'responses', result, {
      model, normalized, providerName: provider.name, provider
    });
  } catch (e) {
    Logger.warn(`[Responses/OpenAI] 签名生成失败: ${e.message}`);
  }
  res.json(result);
  Logger.info(`[Responses/OpenAI] 非流式完成: provider=${provider.id}, model=${model}, latency=${latency}ms, prompt=${normalized.promptTokens}, completion=${normalized.completionTokens}`);
  const metricsSnapshot = attempt.finish({
    promptTokens: normalized.promptTokens,
    completionTokens: normalized.completionTokens,
    completed: true
  });
  return { ...normalized, content: recordedContent, metrics: metricsSnapshot };
}

// 非流式代理 Anthropic 上游，返回 Responses API 格式
async function proxyAnthropicForResponses(provider, model, chatBody, res, req, respId, body, options = {}) {
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const baseUrl = cleanBaseUrl(provider.base_url);
  const url = upstreamUrl(baseUrl, '/messages');
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01'
  });
  if (provider.api_key) headers['x-api-key'] = provider.api_key;

  // 复用与 proxyAnthropic 一致的 OpenAI→Anthropic 消息转换（含 tool / image）
  const systemParts = [];
  const convertedMessages = [];
  for (const m of (chatBody.messages || [])) {
    const role = normalizeMessageRole(m.role);
    if (role === 'system') {
      if (typeof m.content === 'string') systemParts.push({ type: 'text', text: m.content });
      else if (Array.isArray(m.content)) {
        systemParts.push(...m.content.filter(b => b.type === 'text').map(b => ({ ...b })));
      }
      continue;
    }
    if (role === 'tool') {
      convertedMessages.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: m.tool_call_id,
          content: typeof m.content === 'string' ? m.content : String(m.content || '')
        }]
      });
    } else if (role === 'assistant' && m.tool_calls) {
      const content = [];
      if (m.content) {
        const blocks = convertOpenAIContentToAnthropic(m.content);
        if (typeof blocks === 'string' && blocks) content.push({ type: 'text', text: blocks });
        else if (Array.isArray(blocks)) content.push(...blocks);
      }
      for (const tc of m.tool_calls) {
        content.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function?.name || '',
          input: typeof tc.function?.arguments === 'string'
            ? safeParseJson(tc.function.arguments, {})
            : (tc.function?.arguments || {})
        });
      }
      convertedMessages.push({ role: 'assistant', content });
    } else {
      convertedMessages.push({ role, content: convertOpenAIContentToAnthropic(m.content) });
    }
  }
  const upstreamBody = {
    model,
    max_tokens: chatBody.max_tokens || chatBody.max_completion_tokens || 4096,
    messages: convertedMessages,
    stream: false
  };
  if (systemParts.length > 0) upstreamBody.system = systemParts.length === 1 && systemParts[0].cache_control === undefined ? systemParts[0].text : systemParts;
  if (chatBody.temperature !== undefined) upstreamBody.temperature = chatBody.temperature;
  if (chatBody.top_p !== undefined) upstreamBody.top_p = chatBody.top_p;
  if (chatBody.stop) upstreamBody.stop_sequences = Array.isArray(chatBody.stop) ? chatBody.stop : [chatBody.stop];
  if (chatBody.speed) upstreamBody.speed = chatBody.speed;
  if (chatBody.tools) {
    upstreamBody.tools = chatBody.tools.map(t => ({
      name: t.function?.name || t.name,
      description: t.function?.description || t.description,
      input_schema: t.function?.parameters || t.input_schema || { type: 'object', properties: {} },
      ...((t.cache_control ?? t.function?.cache_control) !== undefined ? { cache_control: t.cache_control ?? t.function?.cache_control } : {})
    }));
  }

  const startTime = Date.now();
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: false, model, providerId: provider.id, format: 'anthropic',
    serviceTier: chatBody.service_tier || (chatBody.speed === 'fast' ? 'fast' : null)
  });

  // 代理池支持
  const proxyInfo = await proxyPool.getProxyAgent(provider, affinityKeyForRequest(req, req.body));
  const proxyList = await proxyPool.getProxies(provider);
  const maxRetries = Math.min(MAX_UPSTREAM_ATTEMPTS, Math.max(proxyList.length || 1, 1));
  let currentProxyInfo = proxyInfo;

  Logger.info(`[Responses/Anthropic] 非流式请求: provider=${provider.id}(${provider.name}), model=${model}, proxy=${currentProxyInfo?.proxyUrl || 'none'}`);

  const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
    (proxyInfo) => ({
      url,
      method: 'POST', headers, body: JSON.stringify(upstreamBody),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT),
      agent: proxyInfo?.agent
    }),
    provider,
    currentProxyInfo,
    maxRetries,
    'Responses/Anthropic',
    { requestContext: req._upstreamAttemptContext, model, requestType: 'Responses/Anthropic', affinityKey: affinityKeyForRequest(req, req.body) }
  );
  currentProxyInfo = finalProxyInfo;

  const latency = Date.now() - startTime;

  if (!response.ok) {
    forwardUpstreamRetryAfter(res, response.status, response);
    const data = await readUpstreamErrorBody(response);
    Logger.error(`[Responses/Anthropic] 上游错误: provider=${provider.id}, status=${response.status}, latency=${latency}ms`);
    // Responses API 使用 OpenAI 风格错误（本端点对外是 /v1/responses）
    return respondProxyError(res, response.status, {
      error: {
        message: data.error?.message || (typeof data === 'string' ? data : JSON.stringify(data).slice(0, 500)),
        type: 'server_error',
        code: 'upstream_error'
      }
    }, { suppressErrorResponse });
  }

  const data = await response.json();
  if (currentProxyInfo?.proxyId) {
    proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, latency);
  }

  const output = [];
  const terminal = wireShapes.responsesTerminal(data.stop_reason, false);
  const truncated = terminal.status === 'incomplete';
  const toolCatalog = wireShapes.createResponsesToolCatalog(wireShapes.collectResponsesTools(body));
  if (data.content) {
    const textParts = data.content.filter(b => b.type === 'text');
    const toolParts = data.content.filter(b => b.type === 'tool_use');
    const thinkingParts = data.content.filter(b => b.type === 'thinking');
    const thinkingText = thinkingParts.map(t => t.thinking || '').join('');
    if (thinkingText) {
      const reasoning = wireShapes.reasoningInputItem(`rs_${respId}`, thinkingText);
      if (reasoning) output.push(reasoning);
    }
    if (textParts.length > 0) {
      const text = textParts.map(b => b.text).join('');
      output.push({ id: `msg_${respId}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
    }
    let toolIndex = 0;
    for (const tp of toolParts) {
      if (!tp?.name) continue;
      output.push(wireShapes.responsesToolWire({
        name: tp.name,
        arguments: tp.input,
        callId: tp.id,
        respId,
        index: toolIndex,
        truncated,
        catalog: toolCatalog
      }).item);
      toolIndex++;
    }
  }

  const normalized = normalizeUsageTokens(data.usage, 'anthropic');
  const result = {
    id: respId, object: 'response', created_at: Math.floor(Date.now() / 1000),
    status: terminal.status, error: null, incomplete_details: terminal.incomplete_details,
    instructions: body.instructions || null, max_output_tokens: body.max_output_tokens || null,
    model: data.model || model, output,
    parallel_tool_calls: body.parallel_tool_calls !== false,
    previous_response_id: body.previous_response_id || null,
    reasoning: body.reasoning || { effort: null, summary: null },
    store: false, temperature: body.temperature ?? 1.0,
    text: body.text || { format: { type: 'text' } },
    tool_choice: body.tool_choice || 'auto', tools: body.tools || [],
    top_p: body.top_p ?? 1.0, truncation: body.truncation || 'disabled',
    usage: wireShapes.responsesUsage(data.usage, normalized),
    user: body.user || null, metadata: body.metadata || {},
    output_text: output.filter(o => o.type === 'message').map(o => o.content?.map(c => c.text || '').join('') || '').join('')
  };

  // 注入提示词回显净化：模型复述 system 注入块时，返回前剥离（仅启用注入的请求）
  if (req.apiUser?.injectPrompt) {
    scrubResponsesApiResult(result, req.apiUser.injectPrompt);
  }
  const recordedContent = result.output_text || '';
  forwardUpstreamHeaders(res, response.headers);
  try {
    await finalizeJsonSignature(req, res, 'responses', result, {
      model, normalized, providerName: provider.name, provider
    });
  } catch (e) {
    Logger.warn(`[Responses/Anthropic] 签名生成失败: ${e.message}`);
  }
  res.json(result);
  Logger.info(`[Responses/Anthropic] 非流式完成: provider=${provider.id}, model=${model}, latency=${latency}ms`);
  const metricsSnapshot = attempt.finish({
    promptTokens: normalized.promptTokens,
    completionTokens: normalized.completionTokens,
    completed: true
  });
  return { ...normalized, content: recordedContent, metrics: metricsSnapshot };
}

module.exports = {
  streamOpenAIAsResponses,
  streamAnthropicAsResponses,
  proxyOpenAIForResponses,
  proxyAnthropicForResponses,
};
