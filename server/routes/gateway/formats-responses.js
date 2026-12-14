'use strict';

// 网关实现：convertResponsesInputToMessages, convertToolsToChatCompletions, convertTextFormatToResponseFormat, convertChatCompletionToResponse

const Logger = require('../../logger');
const wireShapes = require('../../protocol/wire-shapes');
const { mediaPlaceholder } = require('../../protocol/helpers');
const protocolBridge = require('../../protocol/bridge');
const { repairToolPairing } = require('../../protocol/tool-pairing');

function buildNativeResponsesBody(body, upstreamModel, forwardReasoning) {
  const request = protocolBridge.decodeRequest('responses', { ...body, model: upstreamModel });
  const upstreamBody = protocolBridge.encodeRequest('responses', request, {
    quirks: protocolBridge.getDialectCapability('responses').quirks,
  });
  if (!forwardReasoning) {
    delete upstreamBody.reasoning;
    delete upstreamBody.reasoning_effort;
  }
  return upstreamBody;
}

// ==================== OpenAI Responses API ====================
// 将 Responses API input 转换为 Chat Completions messages
function convertResponsesInputToMessages(body) {
  const messages = [];

  // instructions → system/developer 消息
  if (body.instructions) {
    if (typeof body.instructions === 'string') {
      messages.push({ role: 'system', content: body.instructions });
    } else if (Array.isArray(body.instructions)) {
      for (const item of body.instructions) {
        if (typeof item === 'string') {
          messages.push({ role: 'system', content: item });
        } else if (item.type === 'message') {
          const role = item.role === 'developer' ? 'system' : item.role;
          const content = typeof item.content === 'string' ? item.content :
            Array.isArray(item.content) ? item.content.map(c => c.text || c.input_text || '').join('') : '';
          messages.push({ role, content });
        }
      }
    }
  }

  // input → messages
  if (!body.input) return messages;

  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: body.input });
    return messages;
  }

  if (!Array.isArray(body.input)) return messages;

  // 将连续的 function_call 合并为一条 assistant 消息（OpenAI Chat 惯例）
  let pendingToolCalls = [];
  const flushPendingToolCalls = () => {
    if (pendingToolCalls.length === 0) return;
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: pendingToolCalls.map(fc => ({
        id: fc.call_id || fc.id,
        type: 'function',
        function: {
          name: fc.name || '',
          arguments: typeof fc.arguments === 'string' ? fc.arguments : JSON.stringify(fc.arguments || {})
        }
      }))
    });
    pendingToolCalls = [];
  };

  for (const item of body.input) {
    if (typeof item === 'string') {
      flushPendingToolCalls();
      messages.push({ role: 'user', content: item });
    } else if (item.type === 'function_call') {
      // Responses API assistant 历史工具调用
      pendingToolCalls.push(item);
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      flushPendingToolCalls();
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id,
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '')
      });
    } else if (item.type === 'custom_tool_call') {
      pendingToolCalls.push({
        call_id: item.call_id || item.id,
        name: item.name || '',
        arguments: JSON.stringify({ input: typeof item.input === 'string' ? item.input : String(item.input ?? '') })
      });
    } else if (item.type === 'additional_tools') {
      // 工具定义由 collectResponsesTools 提升为 Chat tools，不能变成空的 developer 消息。
    } else if (item.type === 'message' || item.role) {
      flushPendingToolCalls();
      const role = (item.role === 'developer') ? 'system' : (item.role || 'user');
      let content;
      if (typeof item.content === 'string') {
        content = item.content;
      } else if (Array.isArray(item.content)) {
        const hasImage = item.content.some(c => c.type === 'input_image' || c.type === 'image_url');
        if (hasImage) {
          content = [];
          for (const c of item.content) {
            if (c.type === 'input_text' || c.type === 'text' || c.type === 'output_text') {
              content.push({ type: 'text', text: c.text || '' });
            } else if (c.type === 'input_image') {
              if (c.image_url) {
                content.push({ type: 'image_url', image_url: { url: c.image_url } });
              } else if (c.file_id) {
                content.push({ type: 'image_url', image_url: { url: c.file_id } });
              }
            } else if (c.type === 'image_url') {
              content.push(c);
            }
          }
        } else {
          content = item.content.map(c => c.text || c.refusal || '').join('');
        }
      } else {
        content = '';
      }
      // assistant 消息可能内嵌 tool_calls
      if (role === 'assistant' && item.tool_calls) {
        messages.push({ role, content: content || null, tool_calls: item.tool_calls });
      } else {
        messages.push({ role, content });
      }
    } else {
      Logger.debug(`[Responses] 忽略未知 input item type: ${item.type}`);
    }
  }
  flushPendingToolCalls();

  // 上游要求 tool 消息紧邻在带对应 tool_calls 的 assistant 之后，且每个
  // tool_call 都要有回应。客户端历史在压缩后可能出现孤儿工具结果或被拆开的
  // 配对，这里统一修复，避免整条请求被上游以 400 拒绝。
  const repaired = repairToolPairing(messages);
  if (repaired.droppedOrphanTools || repaired.repairedPairs || repaired.filledMissingOutputs) {
    Logger.warn(
      `[Responses] 修复工具调用配对: 丢弃孤儿结果=${repaired.droppedOrphanTools}` +
      `, 重新挂接=${repaired.repairedPairs}, 补齐缺失结果=${repaired.filledMissingOutputs}`
    );
  }

  return repaired.messages;
}

// 将 Responses API tools 转换为 Chat Completions tools
function convertToolsToChatCompletions(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const converted = wireShapes.responsesChatTools(tools);
  return converted.length ? converted : undefined;
}

// 将 Responses API text.format 转换为 Chat Completions response_format
function convertTextFormatToResponseFormat(text) {
  if (!text?.format) return undefined;
  const fmt = text.format;
  if (fmt.type === 'json_object') return { type: 'json_object' };
  if (fmt.type === 'json_schema') {
    return {
      type: 'json_schema',
      json_schema: { name: fmt.name, schema: fmt.schema, strict: fmt.strict !== false, description: fmt.description }
    };
  }
  return undefined;
}

// 将 Chat Completions 非流式响应转换为 Responses API 格式
function convertChatCompletionToResponse(data, respId, body) {
  const choice = data.choices?.[0];
  const message = choice?.message;
  const output = [];
  const terminal = wireShapes.responsesTerminal(choice?.finish_reason, false);
  const truncated = terminal.status === 'incomplete';
  const toolCatalog = wireShapes.createResponsesToolCatalog(wireShapes.collectResponsesTools(body));

  if (message?.reasoning_content) {
    const reasoning = wireShapes.reasoningInputItem(`rs_${respId}`, message.reasoning_content);
    if (reasoning) output.push(reasoning);
  }
  const text = (Array.isArray(message?.content) ? message.content : [message?.content || ''])
    .map(part => {
      if (typeof part === 'string') return part;
      if (part?.type === 'text') return part.text || '';
      if (part?.type === 'image_url' || part?.type === 'image' || part?.type === 'media') {
        return mediaPlaceholder(part.type === 'image_url' ? { type: 'image', source: part.image_url } : part);
      }
      return '';
    })
    .join('');
  if (text) {
    output.push({
      id: `msg_${respId}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }]
    });
  }
  if (message?.tool_calls?.length > 0) {
    let toolIndex = 0;
    for (const tc of message.tool_calls) {
      if (!tc?.function?.name) continue;
      output.push(wireShapes.responsesToolWire({
        name: tc.function.name,
        arguments: tc.function.arguments,
        callId: tc.id,
        respId,
        index: toolIndex,
        truncated,
        catalog: toolCatalog
      }).item);
      toolIndex++;
    }
  }
  if (output.length === 0) {
    output.push({
      id: `msg_${respId}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: '', annotations: [] }]
    });
  }

  return wireShapes.responsesBridgeEnvelope({
    respId, model: data.model || body.model, body, terminal,
    output,
    usage: wireShapes.responsesUsage(data.usage),
    outputText: text,
  });
}

function convertAnthropicToResponses(data, respId, body, model, normalized) {
  const output = [];
  const terminal = wireShapes.responsesTerminal(data.stop_reason, false);
  const truncated = terminal.status === 'incomplete';
  const toolCatalog = wireShapes.createResponsesToolCatalog(wireShapes.collectResponsesTools(body));
  const textParts = [];
  const thinkingParts = [];
  const toolParts = [];
  for (const block of data.content || []) {
    if (block.type === 'text') textParts.push(block.text);
    else if (block.type === 'thinking') thinkingParts.push(block.thinking || '');
    else if (block.type === 'tool_use' && block.name) toolParts.push(block);
  }
  const thinkingText = thinkingParts.join('');
  if (thinkingText) {
    const reasoning = wireShapes.reasoningInputItem(`rs_${respId}`, thinkingText);
    if (reasoning) output.push(reasoning);
  }
  const text = textParts.join('');
  if (textParts.length) {
    output.push({ id: `msg_${respId}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
  }
  for (const [index, tool] of toolParts.entries()) {
    output.push(wireShapes.responsesToolWire({
      name: tool.name,
      arguments: tool.input,
      callId: tool.id,
      respId,
      index,
      truncated,
      catalog: toolCatalog,
    }).item);
  }
  return wireShapes.responsesBridgeEnvelope({
    respId, model: data.model || model, body, terminal, output,
    usage: wireShapes.responsesUsage(data.usage, normalized),
    outputText: text,
  });
}

module.exports = {
  buildNativeResponsesBody,
  convertResponsesInputToMessages,
  convertToolsToChatCompletions,
  convertTextFormatToResponseFormat,
  convertChatCompletionToResponse,
  convertAnthropicToResponses,
};
