'use strict';

// 网关实现：affinityKeyForRequest, cloneMessagesForCacheAnnotation, addFourthCacheBreakpoint

const Logger = require('../../logger');
const config = require('../../config-loader');
const crypto = require('crypto');

function affinityKeyForRequest(req, body) {
  const source = body || req?.body || {};
  const promptCacheKey = source.prompt_cache_key;
  if (typeof promptCacheKey === 'string' && promptCacheKey.trim()) return promptCacheKey.trim();
  const userId = source.metadata?.user_id;
  if (typeof userId === 'string' && userId.trim()) return userId.trim();
  const system = source.system ?? source.instructions ?? (Array.isArray(source.messages) ? source.messages.find(m => m.role === 'system')?.content : '');
  const text = typeof system === 'string' ? system : JSON.stringify(system || '');
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function cloneMessagesForCacheAnnotation(messages) {
  return (Array.isArray(messages) ? messages : []).map(message => {
    if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map(block => (block && typeof block === 'object' ? { ...block } : block))
    };
  });
}

function addFourthCacheBreakpoint(upstreamBody, sourceSystem = upstreamBody.system, enabled = config.gateway?.fourth_cache_breakpoint) {
  if (!enabled || !Array.isArray(upstreamBody.messages) || upstreamBody.messages.length < 6) return false;
  const cacheCount = (Array.isArray(sourceSystem) ? sourceSystem : [sourceSystem]).reduce((count, part) => {
    if (part && typeof part === 'object' && part.cache_control) return count + 1;
    return count;
  }, 0) + upstreamBody.messages.reduce((count, message) => {
    const content = Array.isArray(message.content) ? message.content : [];
    return count + content.filter(block => block && typeof block === 'object' && block.cache_control).length;
  }, 0);
  const totalCacheCount = cacheCount + (upstreamBody.tools || []).filter(tool => tool?.cache_control).length + (upstreamBody.cache_control ? 1 : 0);
  if (totalCacheCount > 3 || totalCacheCount === 0) return false;
  const lastUser = upstreamBody.messages[upstreamBody.messages.length - 1];
  if (!lastUser || lastUser.role !== 'user') return false;
  const content = Array.isArray(lastUser.content) ? lastUser.content : [{ type: 'text', text: String(lastUser.content || '') }];
  if (content.some(block => block?.type === 'thinking' || block?.type === 'redacted_thinking')) return false;
  const lastBlock = content[content.length - 1];
  if (!lastBlock || typeof lastBlock !== 'object' || lastBlock.cache_control !== undefined
    || !['text', 'image', 'document', 'tool_use', 'tool_result'].includes(lastBlock.type)) return false;
  lastBlock.cache_control = { type: 'ephemeral' };
  lastUser.content = content;
  Logger.debug('[proxyAnthropic] 已补充第四个缓存断点');
  return true;
}

module.exports = {
  affinityKeyForRequest,
  cloneMessagesForCacheAnnotation,
  addFourthCacheBreakpoint,
};
