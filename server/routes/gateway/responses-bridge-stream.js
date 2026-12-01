'use strict';

const Logger = require('../../logger');
const { createSSEDataReader } = require('../../protocol/sse');
const { markActiveFirstByte } = require('../../utils/request-metrics');
const { watchClientStreamReader } = require('../../utils/stream-reader-cleanup');

function createResponsesBridgeStream(reader, decoder, res, req, respId, model, body, provider) {
  const upstream = watchClientStreamReader(reader, res, req._requestLifecycle?.signal);
  const readData = createSSEDataReader(decoder);
  const emit = payload => upstream.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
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

  async function readUntilCompletion(handleEvent) {
    let chunkCount = 0;
    try {
      await emit({ type: 'response.created', response: baseResponse });
      await emit({ type: 'response.in_progress', response: baseResponse });
      while (true) {
        upstream.assertConnected();
        const { done, value } = await reader.read();
        upstream.assertConnected();
        if (!done) {
          if (chunkCount === 0) markActiveFirstByte(req);
          chunkCount++;
        }
        for (const data of readData(value, done)) {
          upstream.assertConnected();
          if (provider === 'OpenAI' && data === '[DONE]') return chunkCount;
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          await handleEvent(event);
          if (provider === 'Anthropic' && event.type === 'message_stop') return chunkCount;
        }
        if (done) break;
      }
      throw Object.assign(new Error('Upstream stream ended without a completion event'), { code: 'upstream_stream_incomplete' });
    } catch (error) {
      if (error.name !== 'AbortError' && error.name !== 'TimeoutError') {
        Logger.error(`[Responses/${provider}] 流式读取错误: model=${model}, error=${error.message}`);
      }
      throw error;
    } finally {
      await upstream.closeReader();
    }
  }

  async function read(handleEvent) {
    const chunkCount = await readUntilCompletion(handleEvent);
    upstream.assertConnected();
    return chunkCount;
  }

  return { baseResponse, emit, read, dispose: upstream.dispose };
}

module.exports = { createResponsesBridgeStream };
