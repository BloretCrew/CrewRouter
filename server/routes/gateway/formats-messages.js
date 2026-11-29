'use strict';

// 网关实现：convertOpenAIContentToAnthropic, normalizeMessageRole, convertAnthropicToOpenAI, convertOpenAIToAnthropicResponse

const Logger = require('../../logger');
const protocolBridge = require('../../protocol/bridge');
const wireShapes = require('../../protocol/wire-shapes');
const { mediaPlaceholder } = require('../../protocol/helpers');

const { safeParseJson } = require('./errors');

/**
 * 将 OpenAI 多模态 content（string | array）转为 Anthropic content
 * - image_url / data URL → image.source base64 或 url
 * - 已是 Anthropic 块则原样保留
 */
function convertOpenAIContentToAnthropic(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);

  const converted = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text') {
      converted.push({ type: 'text', text: part.text || '', ...(part.cache_control !== undefined ? { cache_control: part.cache_control } : {}) });
    } else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string'
        ? part.image_url
        : (part.image_url?.url || '');
      if (typeof url === 'string' && url.startsWith('data:')) {
        const match = url.match(/^data:([^;]+);base64,(.+)$/s);
        if (match) {
          converted.push({
            type: 'image',
            source: { type: 'base64', media_type: match[1] || 'image/jpeg', data: match[2] },
            ...(part.cache_control !== undefined ? { cache_control: part.cache_control } : {})
          });
        } else {
          Logger.warn('[convertOpenAIContentToAnthropic] 无法解析 data URL 图片');
        }
      } else if (url) {
        converted.push({
          type: 'image',
          source: { type: 'url', url },
          ...(part.cache_control !== undefined ? { cache_control: part.cache_control } : {})
        });
      }
    } else if (part.type === 'image' || part.type === 'tool_use' || part.type === 'tool_result'
      || part.type === 'thinking' || part.type === 'redacted_thinking' || part.type === 'document') {
      converted.push(part);
    } else if (part.text != null && !part.type) {
      converted.push({ type: 'text', text: part.text, ...(part.cache_control !== undefined ? { cache_control: part.cache_control } : {}) });
    }
  }

  if (converted.length === 0) return '';
  if (converted.length === 1 && converted[0].type === 'text' && converted[0].cache_control === undefined) return converted[0].text;
  return converted;
}

/** 规范化消息 role：developer → system（OpenAI 新角色） */
function normalizeMessageRole(role) {
  if (role === 'developer') return 'system';
  return role;
}

// 将 Anthropic 格式请求转换为 OpenAI 格式
function convertAnthropicToOpenAI(body) {
  const ir = protocolBridge.decodeRequest('anthropic', body);
  return protocolBridge.encodeRequest('openai', ir);
}

// 将 OpenAI 格式响应转换为 Anthropic 格式
function convertOpenAIToAnthropicResponse(openaiResp, model) {
  const choice = openaiResp.choices?.[0];
  const message = choice?.message;

  const content = [];
  if (message?.reasoning_content) {
    content.push(wireShapes.thinkingBlock(message.reasoning_content));
  }
  if (message?.content) {
    const parts = Array.isArray(message.content)
      ? message.content
      : [{ type: 'text', text: message.content }];
    for (const part of parts) {
      if (typeof part === 'string') content.push({ type: 'text', text: part });
      else if (part?.type === 'text') content.push({ type: 'text', text: part.text || '' });
      else if (part?.type === 'image_url' || part?.type === 'image' || part?.type === 'media') {
        content.push({ type: 'text', text: mediaPlaceholder(part.type === 'image_url' ? { type: 'image', source: part.image_url } : part) });
      }
    }
  }
  if (message?.tool_calls) {
    for (const tc of message.tool_calls) {
      if (!tc?.function?.name) continue;
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function.name,
        input: safeParseJson(tc.function.arguments, {})
      });
    }
  }

  return {
    id: openaiResp.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content,
    model,
    stop_reason: wireShapes.anthropicStopReason(choice?.finish_reason),
    stop_sequence: null,
    usage: wireShapes.anthropicUsage(openaiResp.usage)
  };
}

module.exports = {
  convertOpenAIContentToAnthropic,
  normalizeMessageRole,
  convertAnthropicToOpenAI,
  convertOpenAIToAnthropicResponse,
};
