'use strict';

function buildAnthropicRequestBody(model, messages, options, stream) {
  const systemMessage = messages.find(message => message.role === 'system');
  const nonSystemMessages = messages.filter(message => message.role !== 'system');

  const body = {
    model,
    max_tokens: options.max_tokens || 4096,
    messages: nonSystemMessages.map(message => ({
      role: message.role,
      content: message.content
    })),
    stream
  };

  // 透传工具调用定义（OpenAI 格式 -> Anthropic 格式）
  if (options.tools) {
    body.tools = options.tools.map(tool => ({
      name: tool.function?.name || tool.name,
      description: tool.function?.description || tool.description,
      input_schema: tool.function?.parameters || tool.input_schema
    }));
  }
  if (options.tool_choice) {
    const choice = options.tool_choice;
    if (choice === 'auto') body.tool_choice = { type: 'auto' };
    else if (choice === 'required') body.tool_choice = { type: 'any' };
    else if (choice === 'none') body.tool_choice = { type: 'none' };
    else if (choice.type === 'function') body.tool_choice = { type: 'tool', name: choice.function?.name };
    else body.tool_choice = choice;
  }

  if (systemMessage) {
    body.system = systemMessage.content;
  }

  if (options.temperature !== undefined) {
    body.temperature = options.temperature;
  }

  return body;
}

module.exports = { buildAnthropicRequestBody };
