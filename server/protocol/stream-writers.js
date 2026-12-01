'use strict';

const { createOpenAIWriter } = require('./stream-writers/openai');
const { createAnthropicWriter } = require('./stream-writers/anthropic');
const { createResponsesWriter } = require('./stream-writers/responses');
const { createGeminiWriter } = require('./stream-writers/gemini');
const { createInteractionsWriter } = require('./stream-writers/interactions');

/**
 * Stateful stream writers: canonical IR stream events -> client wire format.
 *
 * A writer never parses upstream bytes; `server/gateway/bridge-proxy.js`
 * decodes every upstream event to IR first. Writers therefore only need to
 * handle the IR vocabulary (text / thinking / tool_call / tool_call_delta /
 * completedTools / media / finish / usage) and their own protocol envelopes.
 */

function createStreamWriter(dialect, options = {}) {
  switch (dialect) {
    case 'openai':
      return createOpenAIWriter(options);
    case 'anthropic':
      return createAnthropicWriter(options);
    case 'responses':
      return createResponsesWriter(options);
    case 'gemini':
      return createGeminiWriter(options);
    case 'interactions':
      return createInteractionsWriter(options);
    default:
      throw new Error(`Unsupported stream writer dialect: ${dialect}`);
  }
}

module.exports = {
  createStreamWriter,
  createOpenAIWriter,
  createAnthropicWriter,
  createResponsesWriter,
  createGeminiWriter,
  createInteractionsWriter
};
