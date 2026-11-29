'use strict';

// 网关实现：irText, injectPromptIntoIr, scrubPromptFromBlocks, clientErrorBody

const googleError = require('../../utils/google-error');

function irText(blocks) {
  return (blocks || []).filter(block => block.type === 'text').map(block => block.text || '').join('');
}

function injectPromptIntoIr(ir, prompt) {
  const text = String(prompt || '');
  if (!text) return ir;
  const message = { role: 'user', blocks: [{ type: 'text', text }] };
  const messages = ir.messages || [];
  const firstUser = messages.findIndex(item => item.role === 'user');
  if (firstUser === -1) messages.push(message);
  else messages.splice(firstUser, 0, message);
  ir.messages = messages;
  return ir;
}

function scrubPromptFromBlocks(blocks, prompt) {
  if (!prompt) return blocks;
  for (const block of blocks || []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      block.text = block.text.split(prompt).join('');
    }
  }
  return blocks;
}

function clientErrorBody(dialect, status, message, options = {}) {
  if (dialect === 'gemini') {
    const upstream = options.upstream;
    if (upstream && upstream.error && upstream.error.status) return upstream;
    return googleError.googleErrorBody(status, message, { reason: upstream?.error?.code || upstream?.error?.type });
  }
  if (dialect === 'interactions') {
    return { error: { code: status === 429 ? 'rate_limit' : 'server_error', message } };
  }
  if (dialect === 'anthropic') {
    return { type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message } };
  }
  return { error: { message, type: status === 429 ? 'rate_limit_error' : 'server_error' } };
}

module.exports = {
  irText,
  injectPromptIntoIr,
  scrubPromptFromBlocks,
  clientErrorBody,
};
