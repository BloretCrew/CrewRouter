'use strict';

// Regression coverage for the local transcript polling fallback in
// public/js/blora-agent.js. The fallback must show a persisted reply even when
// SSE frames are buffered or dropped, without appending duplicated deltas.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../public/js/blora-agent.js'), 'utf8');
const context = vm.createContext({
  window: {},
  document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
  console,
  setInterval,
  clearInterval,
  setTimeout,
  clearTimeout,
  t: (value) => value,
  Dom: { escapeHtml: (value) => String(value ?? '') },
  setHTML: () => {},
  customElements: { whenDefined: async () => {} },
  fetch: async () => { throw new Error('unexpected fetch'); },
});
vm.runInContext(source, context, { filename: 'blora-agent.js' });
const page = context.window.BloraAgentPage;
assert.ok(page, 'BloraAgentPage must be defined');

async function main() {
  page.localThreadId = 1;
  page.currentRequestId = 'req_1';
  page.currentRunId = 'run_1';
  page.localSequence = 0;
  page.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }];
  page.localAssistant = '';
  page.localDeltaSuppressed = false;
  page.renderThread = () => {};
  page.renderConnectorStatus = () => {};
  let streaming = null;
  let stopped = false;
  page.setStreaming = (value) => { streaming = value; };
  page.stopLocalEvents = () => { stopped = true; page.stopLocalTranscriptSync(); };
  page.localSawSse = false;
  page.localLastSseAt = 0;
  page.localTranscriptStartedAt = Date.now() - 5000;

  context.fetch = async () => ({
    ok: true,
    json: async () => ({
      latestRun: { request_id: 'req_1', status: 'succeeded' },
      connectorSequence: 10,
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'full reply' }],
    }),
  });
  await page.syncLocalTranscript(1, 'req_1');
  assert.equal(page.localAssistant, 'full reply');
  assert.equal(page.messages.at(-1).content, 'full reply');
  assert.equal(page.localDeltaSuppressed, true, 'fallback snapshot suppresses buffered deltas');
  assert.equal(streaming, false);
  assert.equal(stopped, true);
  assert.equal(page.localSequence, 10);

  // Recent SSE traffic must not be overwritten by the polling snapshot, or
  // normal streaming would appear to arrive in one chunk.
  page.localAssistant = 'streamed';
  page.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'streamed' }];
  page.localSawSse = true;
  page.localLastSseAt = Date.now();
  page.localDeltaSuppressed = false;
  context.fetch = async () => ({
    ok: true,
    json: async () => ({
      latestRun: { request_id: 'req_1', status: 'running' },
      connectorSequence: 9,
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'full reply' }],
    }),
  });
  await page.syncLocalTranscript(1, 'req_1');
  assert.equal(page.localAssistant, 'streamed', 'fallback must not overwrite live SSE deltas');
  assert.equal(page.localDeltaSuppressed, false);

  // A buffered delta that reaches the browser after the snapshot must not
  // duplicate the reply.
  page.localAssistant = 'full reply';
  page.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'full reply' }];
  page.localDeltaSuppressed = true;
  page.localSawSse = true;
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 9,
    event: { type: 'assistant.delta', payload: { text: 'full reply' } },
  }, 'req_1');
  assert.equal(page.localAssistant, 'full reply');
  assert.equal(page.messages.at(-1).content, 'full reply');

  // Normal streaming still appends incremental deltas.
  page.localDeltaSuppressed = false;
  page.localAssistant = '';
  page.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }];
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 9,
    event: { type: 'assistant.delta', payload: { text: 'hello' } },
  }, 'req_1');
  assert.equal(page.localAssistant, 'hello');
  assert.equal(page.messages.at(-1).content, 'hello');

  // The final completed event always wins and releases suppression.
  page.localDeltaSuppressed = true;
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 10,
    event: { type: 'assistant.message.completed', payload: { text: 'final' } },
  }, 'req_1');
  assert.equal(page.localAssistant, 'final');
  assert.equal(page.localDeltaSuppressed, false);

  // Tool calls and reasoning render inline in the local transcript.
  page.localSawSse = true;
  page.localLastSseAt = Date.now();
  page.localAssistant = '';
  page.localReasoning = '';
  page.messages = [{ role: 'user', content: 'hi' }];
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 11,
    event: { type: 'tool.requested', payload: { tool: 'bash', arguments: { command: 'ls' }, call_id: 'call_1' } },
  }, 'req_1');
  assert.equal(page.messages.at(-1).role, 'tool');
  assert.equal(page.messages.at(-1).tool_name, 'bash');
  assert.equal(page.messages.at(-1).tool_calls.status, 'running');
  // A retried request for the same call id updates the existing card.
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 12,
    event: { type: 'tool.requested', payload: { tool: 'bash', arguments: { command: 'ls -la' }, call_id: 'call_1' } },
  }, 'req_1');
  assert.equal(page.messages.filter(message => message.role === 'tool').length, 1);
  assert.deepEqual(page.messages.at(-1).tool_calls.arguments, { command: 'ls -la' });
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 13,
    event: { type: 'tool.output', payload: { text: 'file.txt', call_id: 'call_1' } },
  }, 'req_1');
  assert.equal(page.messages.at(-1).content, 'file.txt');
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 14,
    event: { type: 'tool.completed', payload: { tool: 'bash', ok: true, call_id: 'call_1' } },
  }, 'req_1');
  assert.equal(page.messages.at(-1).tool_calls.status, 'succeeded');
  const toolHtml = page.bubbleHtml(page.messages.at(-1));
  assert.match(toolHtml, /bash/);
  assert.match(toolHtml, /file\.txt/);
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 15,
    event: { type: 'assistant.reasoning', payload: { text: 'thinking' } },
  }, 'req_1');
  assert.equal(page.messages.at(-1).role, 'reasoning');
  assert.equal(page.messages.at(-1).content, 'thinking');
  assert.match(page.bubbleHtml(page.messages.at(-1)), /thinking/);

  // Slash commands are handled locally and never become model prompts.
  page.models = [{ id: 'model-1', name: 'Model One' }];
  page.connectorById = () => null;
  page.selectedModel = () => 'model-1';
  page.selectedPermission = () => 'default';
  page.setModel = (id) => { page.modelSet = id; };
  page.currentRequestId = null;
  page.streaming = false;
  page.messages = [];
  await page.runLocalCommand('/help');
  assert.equal(page.messages.at(-1).role, 'system');
  assert.match(page.messages.at(-1).content, /可用命令/);
  await page.runLocalCommand('/model model-1');
  assert.equal(page.modelSet, 'model-1');
  await page.runLocalCommand('/permission plan');
  assert.match(page.messages.at(-1).content, /plan/);
  await page.runLocalCommand('/cancel');
  assert.match(page.messages.at(-1).content, /没有运行/);

  console.log('Local transcript fallback: snapshot, suppression and completion verified.');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });