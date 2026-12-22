'use strict';

const {
  omitKnown, withPassthrough, contentToText,
  DEFAULT_IMAGE_MIME, imageSourceToAnthropic,
  parseDataUri, mediaPlaceholder, isMediaBlock, withMediaPlaceholders
} = require('./helpers');
const { usageImageTokens } = require('../utils/usage-image-tokens');
const { ANTHROPIC_USAGE_COUNT_KEYS, mergeAnthropicUsageCounts, anthropicInputTokens } = require('../utils/anthropic-usage-counts');

const REQUEST_KEYS = new Set(['model', 'messages', 'system', 'max_tokens', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'stream', 'tools', 'tool_choice', 'thinking']);
const RESPONSE_KEYS = new Set(['id', 'type', 'role', 'content', 'model', 'stop_reason', 'stop_sequence', 'usage']);
const EVENT_KEYS = new Set(['type', 'index', 'content_block', 'delta', 'message', 'usage']);

function decodeBlock(block) {
  if (typeof block === 'string') return { type: 'text', text: block };
  const passthrough = { anthropic: omitKnown(block, new Set(['type', 'text', 'thinking', 'data', 'signature', 'source', 'id', 'name', 'input', 'tool_use_id', 'content', 'is_error', 'cache_control'])) };
  if (block.type === 'text') return { type: 'text', text: block.text || '', cacheControl: block.cache_control, passthrough };
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return { type: 'thinking', thinking: block.thinking || '', data: block.data, signature: block.signature, redacted: block.type === 'redacted_thinking', passthrough };
  if (block.type === 'image') return { type: 'image', source: block.source, cacheControl: block.cache_control, passthrough };
  if (block.type === 'document') {
    const source = block.source || {};
    return {
      type: 'media', mediaType: 'document',
      mimeType: source.media_type || source.mime_type || 'application/pdf',
      data: source.type === 'base64' ? source.data : undefined,
      fileUri: source.type === 'url' ? source.url : undefined,
      fileId: source.type === 'file' ? source.file_id : undefined,
      cacheControl: block.cache_control,
      passthrough
    };
  }
  if (block.type === 'tool_use') return { type: 'tool_call', id: block.id, name: block.name, input: block.input || {}, cacheControl: block.cache_control, passthrough };
  if (block.type === 'tool_result') return { type: 'tool_result', toolCallId: block.tool_use_id, content: decodeContent(block.content), isError: block.is_error, cacheControl: block.cache_control, passthrough };
  return { type: 'raw', value: block };
}

function decodeContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.map(decodeBlock) : [];
}

function encodeBlock(block) {
  let value;
  if (block.type === 'text') value = { type: 'text', text: block.text || '' };
  else if (block.type === 'thinking') value = block.redacted ? { type: 'redacted_thinking', data: block.data ?? '' } : { type: 'thinking', thinking: block.thinking || '', ...(block.signature !== undefined ? { signature: block.signature } : {}) };
  else if (block.type === 'image') {
    const source = imageSourceToAnthropic(block.source);
    if (!source) return null;
    value = { type: 'image', source };
  }
  else if (block.type === 'media') {
    if (block.mediaType === 'image') {
      const uri = block.fileUri || block.url || block.uri;
      if (uri) {
        value = { type: 'image', source: { type: 'url', url: uri } };
      } else if (block.data) {
        value = { type: 'image', source: { type: 'base64', media_type: block.mimeType || DEFAULT_IMAGE_MIME, data: block.data } };
      } else {
        value = { type: 'text', text: mediaPlaceholder(block) };
      }
    } else if (block.mediaType === 'document') {
      const uri = block.fileUri || block.url || block.uri;
      const parsedFileData = parseDataUri(block.fileData);
      const data = block.data || parsedFileData?.data
        || (typeof block.fileData === 'string' && !/^data:/i.test(block.fileData) ? block.fileData : undefined);
      const mimeType = block.mimeType || parsedFileData?.mimeType || 'application/pdf';
      if (uri) {
        value = { type: 'document', source: { type: 'url', url: uri } };
      } else if (block.fileId) {
        value = { type: 'document', source: { type: 'file', file_id: block.fileId } };
      } else if (data) {
        value = { type: 'document', source: { type: 'base64', media_type: mimeType, data } };
      } else {
        value = { type: 'text', text: mediaPlaceholder(block) };
      }
    } else {
      value = { type: 'text', text: mediaPlaceholder(block) };
    }
  }
  else if (block.type === 'tool_call') value = { type: 'tool_use', id: block.id, name: block.name, input: block.input || {} };
  else if (block.type === 'tool_result') value = { type: 'tool_result', tool_use_id: block.toolCallId, content: encodeContent(block.content || []), ...(block.isError !== undefined ? { is_error: block.isError } : {}) };
  else if (block.type === 'raw') return block.value;
  else return null;
  if (block.cacheControl !== undefined) value.cache_control = block.cacheControl;
  return withPassthrough(value, block.passthrough?.anthropic);
}

function encodeContent(blocks) {
  return (blocks || []).map(encodeBlock).filter(Boolean);
}

function decodeMessage(message) {
  return { role: message.role, blocks: decodeContent(message.content), passthrough: { anthropic: omitKnown(message, new Set(['role', 'content'])) } };
}

function encodeMessage(message) {
  const blocks = message.role === 'user' || message.role === 'tool'
    ? message.blocks
    : withMediaPlaceholders(message.blocks);
  return withPassthrough({ role: message.role === 'tool' ? 'user' : message.role, content: encodeContent(blocks) }, message.passthrough?.anthropic);
}

function decodeSystem(system) {
  if (!system) return [];
  const blocks = typeof system === 'string' ? [{ type: 'text', text: system }] : decodeContent(system);
  return [{ role: 'system', blocks }];
}

function decodeRequest(body) {
  return {
    kind: 'request', sourceDialect: 'anthropic', model: body.model,
    messages: [...decodeSystem(body.system), ...(body.messages || []).map(decodeMessage)],
    tools: (body.tools || []).map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.input_schema || {}, cacheControl: tool.cache_control, passthrough: { anthropic: omitKnown(tool, new Set(['name', 'description', 'input_schema', 'cache_control'])) } })),
    toolChoice: body.tool_choice,
    parameters: {
      maxTokens: body.max_tokens, maxTokensField: 'max_tokens', temperature: body.temperature,
      topP: body.top_p, topK: body.top_k, stop: body.stop_sequences, stream: body.stream,
      streamUsage: body.stream ? true : undefined, thinking: body.thinking,
      responseFormat: body.output_config?.format,
      responseSchema: body.output_config?.format?.schema,
      responseMimeType: body.output_config?.format?.type === 'json_schema' ? 'application/json' : undefined
    },
    passthrough: { anthropic: omitKnown(body, REQUEST_KEYS) }
  };
}

function encodeRequest(ir) {
  const systemMessages = (ir.messages || []).filter(message => message.role === 'system' || message.role === 'developer');
  const regularMessages = (ir.messages || []).filter(message => message.role !== 'system' && message.role !== 'developer');
  const body = { model: ir.model, messages: regularMessages.map(encodeMessage), max_tokens: ir.parameters?.maxTokens ?? 4096 };
  if (systemMessages.length) {
    const blocks = systemMessages.flatMap(message => message.blocks || []).map(encodeBlock).filter(Boolean);
    body.system = blocks.length === 1 && blocks[0].type === 'text' && Object.keys(blocks[0]).length === 2 ? blocks[0].text : blocks;
  }
  const p = ir.parameters || {};
  if (p.temperature !== undefined) body.temperature = p.temperature;
  if (p.topP !== undefined) body.top_p = p.topP;
  if (p.topK !== undefined) body.top_k = p.topK;
  if (p.stop !== undefined) body.stop_sequences = Array.isArray(p.stop) ? p.stop : [p.stop];
  if (p.stream !== undefined) body.stream = p.stream;
  if (p.thinking !== undefined) {
    const budget = Number(p.thinking.budget_tokens);
    body.thinking = {
      type: p.thinking.type || 'enabled',
      ...(Number.isFinite(budget) && p.thinking.type !== 'disabled' ? { budget_tokens: Math.max(1024, budget) } : {})
    };
  } else if (p.reasoningEffort !== undefined) body.thinking = { type: 'enabled', budget_tokens: { low: 1024, medium: 4096, high: 8192 }[p.reasoningEffort] || 4096 };
  if (p.responseFormat !== undefined) {
    body.output_config = { ...(body.output_config || {}), format: p.responseFormat };
  } else if (p.responseSchema) {
    body.output_config = {
      ...(body.output_config || {}),
      format: { type: 'json_schema', schema: p.responseSchema }
    };
  } else if (p.responseMimeType === 'application/json') {
    body.output_config = { ...(body.output_config || {}), format: { type: 'json_object' } };
  }
  if (ir.tools?.length) body.tools = ir.tools.map(tool => withPassthrough({ name: tool.name, description: tool.description, input_schema: tool.inputSchema || {}, ...(tool.cacheControl !== undefined ? { cache_control: tool.cacheControl } : {}) }, tool.passthrough?.anthropic));
  if (ir.toolChoice !== undefined) {
    if (ir.toolChoice === 'auto') body.tool_choice = { type: 'auto' };
    else if (ir.toolChoice === 'required') body.tool_choice = { type: 'any' };
    else if (ir.toolChoice === 'none') body.tool_choice = { type: 'none' };
    else if (ir.toolChoice?.type === 'function') body.tool_choice = { type: 'tool', name: ir.toolChoice.function?.name };
    else body.tool_choice = ir.toolChoice;
  }
  return withPassthrough(body, ir.passthrough?.anthropic);
}

function decodeUsage(usage) {
  if (!usage) return undefined;
  const counts = {};
  mergeAnthropicUsageCounts(counts, usage);
  return {
    inputTokens: anthropicInputTokens(counts) ?? 0,
    outputTokens: counts.output_tokens ?? 0,
    cachedInputTokens: counts.cache_read_input_tokens ?? 0,
    cacheCreationInputTokens: counts.cache_creation_input_tokens ?? 0,
    imageTokens: usageImageTokens(usage, 'anthropic'),
    passthrough: { anthropic: omitKnown(usage, ANTHROPIC_USAGE_COUNT_KEYS) }
  };
}

function encodeUsage(usage) {
  if (!usage) return undefined;
  const cached = usage.cachedInputTokens || 0;
  const created = usage.cacheCreationInputTokens || 0;
  const input = (usage.inputTokens || 0) + (usage.toolUseInputTokens || 0);
  return withPassthrough({ input_tokens: Math.max(0, input - cached - created), output_tokens: usage.outputTokens || 0, cache_read_input_tokens: cached, cache_creation_input_tokens: created }, usage.passthrough?.anthropic);
}

function decodeResponse(body) {
  return { kind: 'response', sourceDialect: 'anthropic', id: body.id, model: body.model, message: { role: body.role || 'assistant', blocks: decodeContent(body.content) }, finishReason: body.stop_reason, stopSequence: body.stop_sequence, usage: decodeUsage(body.usage), passthrough: { anthropic: omitKnown(body, RESPONSE_KEYS) } };
}

function encodeResponse(ir) {
  const body = { id: ir.id || `msg_${Date.now()}`, type: 'message', role: 'assistant', content: encodeContent(withMediaPlaceholders(ir.message?.blocks || [])), model: ir.model, stop_reason: ({ stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use' }[ir.finishReason] || ir.finishReason || 'end_turn'), stop_sequence: ir.stopSequence || null, usage: encodeUsage(ir.usage) || { input_tokens: 0, output_tokens: 0 } };
  return withPassthrough(body, ir.passthrough?.anthropic);
}

function decodeStreamEvent(event) {
  let delta = null;
  if (event.type === 'content_block_start') {
    const block = decodeBlock(event.content_block);
    if (block.type === 'tool_call') {
      block.index = event.index ?? 0;
      block.streamDelta = true;
    }
    delta = { role: 'assistant', blocks: [block] };
  }
  else if (event.type === 'content_block_delta') {
    if (event.delta?.type === 'text_delta') delta = { role: 'assistant', blocks: [{ type: 'text', text: event.delta.text || '' }] };
    else if (event.delta?.type === 'thinking_delta') delta = { role: 'assistant', blocks: [{ type: 'thinking', thinking: event.delta.thinking || '' }] };
    else if (event.delta?.type === 'signature_delta') delta = { role: 'assistant', blocks: [{ type: 'thinking', thinking: '', signature: event.delta.signature || '' }] };
    else if (event.delta?.type === 'input_json_delta') delta = { role: 'assistant', blocks: [{ type: 'tool_call_delta', argumentsText: event.delta.partial_json || '', index: event.index || 0 }] };
  }
  // delta 上的未知字段（如 message_delta 中的 safeguard_results）单独保留，供同方言编码还原
  const deltaExtra = event.delta && typeof event.delta === 'object'
    ? omitKnown(event.delta, new Set(['type', 'text', 'thinking', 'partial_json', 'signature', 'stop_reason', 'stop_sequence']))
    : null;
  return { kind: 'stream_event', sourceDialect: 'anthropic', id: event.message?.id, model: event.message?.model, eventType: event.type, index: event.index, delta, finishReason: ({ end_turn: 'stop', max_tokens: 'length', tool_use: 'tool_calls', stop_sequence: 'stop', refusal: 'content_filter' }[event.delta?.stop_reason] || event.delta?.stop_reason), usage: decodeUsage(event.usage || event.message?.usage), deltaExtra, passthrough: { anthropic: omitKnown(event, EVENT_KEYS) },
    ...(event.type === 'content_block_stop' ? { completedTools: [{ index: event.index }] } : {}) };
}

function encodeStreamEvent(ir) {
  let event;
  const block = ir.delta?.blocks?.[0];
  if (ir.eventType === 'message_start') event = { type: 'message_start', message: encodeResponse({ ...ir, message: ir.delta || { blocks: [] } }) };
  else if (isMediaBlock(block)) event = { type: 'content_block_delta', index: ir.index || 0, delta: { type: 'text_delta', text: mediaPlaceholder(block) } };
  else if (ir.eventType === 'content_block_start' || block?.type === 'tool_call') event = { type: 'content_block_start', index: ir.index || 0, content_block: encodeBlock(block) };
  else if (block?.type === 'text') event = { type: 'content_block_delta', index: ir.index || 0, delta: { type: 'text_delta', text: block.text || '' } };
  else if (block?.type === 'thinking') event = { type: 'content_block_delta', index: ir.index || 0, delta: { type: 'thinking_delta', thinking: block.thinking || '' } };
  else if (block?.type === 'tool_call_delta') event = { type: 'content_block_delta', index: block.index || ir.index || 0, delta: { type: 'input_json_delta', partial_json: block.argumentsText || '' } };
  else if (ir.eventType === 'usage' || ir.eventType === 'message_delta' || ir.finishReason) {
    // 同方言往返时保留 delta 上的未知字段（如服务端安全检查的 safeguard_results）
    const extraDelta = ir.deltaExtra && typeof ir.deltaExtra === 'object' ? ir.deltaExtra : {};
    event = {
      type: 'message_delta',
      delta: { ...extraDelta, stop_reason: ir.finishReason || null, stop_sequence: extraDelta.stop_sequence ?? null },
      ...(ir.usage ? { usage: encodeUsage(ir.usage) } : {})
    };
  }
  else event = { type: ir.eventType || 'message_stop' };
  return withPassthrough(event, ir.passthrough?.anthropic);
}

module.exports = { decodeRequest, encodeRequest, decodeResponse, encodeResponse, decodeStreamEvent, encodeStreamEvent, contentToText };
