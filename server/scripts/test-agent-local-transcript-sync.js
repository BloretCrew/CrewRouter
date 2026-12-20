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
  window: { addEventListener: () => {}, removeEventListener: () => {} },
  document: {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    hidden: false,
  },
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
  classifyToolEvent: (evt) => (evt.name === 'bash' ? 'bash' : 'other'),
  summarySentence: (groups, hashes, t, thinkingCount) => `bash=${groups.bash || 0} thinking=${thinkingCount || 0}`,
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
  const realSetStreaming = page.setStreaming;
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

  // Thinking must be inserted before the empty assistant placeholder created by
  // the composer, and each new answer segment must not inherit old reasoning.
  page.currentRequestId = 'req_1';
  page.currentRunId = 'run_1';
  page.localDeltaSuppressed = false;
  page.localAssistant = '';
  page.localReasoning = '';
  page.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }];
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 20,
    event: { type: 'assistant.reasoning', payload: { text: 'think one' } },
  }, 'req_1');
  assert.deepEqual(page.messages.map(message => message.role), ['user', 'reasoning', 'assistant']);
  assert.equal(page.messages[1].content, 'think one');
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 21,
    event: { type: 'assistant.delta', payload: { text: 'answer' } },
  }, 'req_1');
  assert.deepEqual(page.messages.map(message => message.role), ['user', 'reasoning', 'assistant']);
  assert.equal(page.messages[2].content, 'answer');
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 22,
    event: { type: 'assistant.reasoning', payload: { text: 'think two' } },
  }, 'req_1');
  assert.equal(page.messages.at(-1).role, 'reasoning');
  assert.equal(page.messages.at(-1).content, 'think two', 'reasoning accumulation must reset per segment');
  page.localAssistant = '';
  page.localReasoning = '';
  page.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }];
  page.handleLocalEvent({
    kind: 'run.event', requestId: 'req_1', runId: 'run_1', sequence: 23,
    event: { type: 'tool.requested', payload: { tool: 'bash', arguments: { command: 'ls' }, call_id: 'call_order' } },
  }, 'req_1');
  assert.deepEqual(page.messages.map(message => message.role), ['user', 'tool', 'assistant']);

  // Consecutive tool calls are folded into one summary row, like the session
  // timeline. Errors stay visible and the raw cards remain expandable.
  page.messages = [
    { role: 'user', content: 'hi' },
    { role: 'reasoning', content: 'plan' },
    { role: 'tool', tool_name: 'bash', tool_call_id: 'c1', content: 'a', tool_calls: { status: 'succeeded', arguments: { command: 'ls' } } },
    { role: 'tool', tool_name: 'bash', tool_call_id: 'c2', content: '', tool_calls: { status: 'failed', arguments: { command: 'pwd' }, error: 'boom' } },
    { role: 'tool', tool_name: 'bash', tool_call_id: 'c3', content: 'c', tool_calls: { status: 'succeeded', arguments: { command: 'true' } } },
  ];
  page.streaming = false;
  const summaryHtml = page.messagesHtml();
  assert.match(summaryHtml, /ba-activity/);
  assert.match(summaryHtml, /bash=3 thinking=1/);
  assert.match(summaryHtml, /1 项失败/);
  assert.match(summaryHtml, /3 次操作/);
  assert.equal((summaryHtml.match(/class="ba-tool"/g) || []).length, 3, 'grouped tools render once inside details');

  // Two or more reasoning blocks without tools fold into a thinking summary.
  page.messages = [
    { role: 'user', content: 'hi' },
    { role: 'reasoning', content: 'one' },
    { role: 'reasoning', content: 'two' },
  ];
  const thinkingHtml = page.messagesHtml();
  assert.match(thinkingHtml, /ba-thinking-detail/);
  assert.match(thinkingHtml, /one\ntwo/, 'consecutive reasoning rows merge into one thought block');
  assert.doesNotMatch(thinkingHtml, /已深度思考/);

  // A single reasoning block stays as its own compact row.
  page.messages = [{ role: 'user', content: 'hi' }, { role: 'reasoning', content: 'only' }];
  const singleThinkingHtml = page.messagesHtml();
  assert.match(singleThinkingHtml, /ba-thinking-detail/);
  assert.doesNotMatch(singleThinkingHtml, /已深度思考/);
  page.messages = [];

  // Persisted rows created by an early text delta can put the answer before its
  // thinking; rendering normalizes the pair by connector sequence.
  page.messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'answer', connector_sequence: 10 },
    { role: 'reasoning', content: 'thought', connector_sequence: 9 },
  ];
  const reordered = page.messagesHtml();
  assert.ok(reordered.indexOf('ba-thinking-detail') < reordered.indexOf('ba-bubble--assistant'),
    'thinking must render before the answer it preceded');

  // A reconciled run clears the false interrupted/review state and reloads the
  // transcript that was backfilled while the connector was offline.
  page.localThreadId = 1;
  page.localInterrupted = 'req_1';
  page.localReviewReady = false;
  page.currentRequestId = 'req_1';
  page.currentRunId = 'run_1';
  let reloaded = false;
  const originalLoadLocalThread = page.loadLocalThread;
  page.loadLocalThread = async () => { reloaded = true; };
  page.handleLocalEvent({ kind: 'run.status', requestId: 'req_1', runId: 'run_1', status: 'running', recovered: true }, 'req_1');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(page.localInterrupted, null);
  assert.equal(reloaded, true);
  page.loadLocalThread = originalLoadLocalThread;

  // Daemon uptime formatting is shared by the status panel.
  assert.equal(page.formatUptime(0), '-');
  assert.equal(page.formatUptime(90_000), '1m 30s');
  assert.equal(page.formatUptime(3_600_000), '1h 0m');
  assert.equal(page.formatUptime(90_061_000), '1d 1h 1m');

  const daemonPanel = { hidden: true, innerHTML: '', dataset: {} };
  const originalGetElementById = context.document.getElementById;
  context.document.getElementById = (id) => (id === 'baDaemonPanel' ? daemonPanel : null);
  page.renderDaemonPanel({ id: 'conn_1', name: 'dev-box' }, {
    version: '27.0.0', pid: 42, uptimeMs: 90_000, binaryReplaced: false,
    sessions: { total: 3, running: 1 },
    connector: { connected: true, state: 'online', lastHeartbeatAt: '2026-12-10T00:00:00Z' },
  });
  assert.match(daemonPanel.innerHTML, /v27\.0\.0/);
  assert.match(daemonPanel.innerHTML, /PID 42/);
  assert.match(daemonPanel.innerHTML, /1m 30s/);
  assert.match(daemonPanel.innerHTML, /1 · 会话总数 3/);
  page.renderDaemonPanel({ id: 'conn_1', name: 'dev-box' }, {
    version: '27.0.0', pid: 42, uptimeMs: 1000, binaryReplaced: true,
    sessions: { total: 0, running: 0 }, connector: { connected: false, state: 'offline' },
  });
  assert.match(daemonPanel.innerHTML, /磁盘上的 Blora 二进制已更新/);
  context.document.getElementById = originalGetElementById;

  // While Blora works, CR shows the 44-shape SVG loader.
  const starNode = { hidden: true, innerHTML: '', style: {} };
  context.document.getElementById = (id) => (id === 'baStar' ? starNode : null);
  realSetStreaming.call(page, true);
  assert.equal(starNode.hidden, false);
  assert.match(starNode.innerHTML, /<path /);
  realSetStreaming.call(page, false);
  assert.equal(starNode.hidden, true);
  assert.equal(page.starTimer, null);
  context.document.getElementById = originalGetElementById;

  // TUI-origin runs are adopted while CR is idle: approvals appear, events
  // render, and their terminal status does not close the session stream.
  const stubSetStreaming = page.setStreaming;
  page.setStreaming = function (value) { realSetStreaming.call(page, value); };
  try {
  page.currentRequestId = 'req_old';
  page.currentRunId = 'run_old';
  page.crRunRequestId = null;
  page.streaming = false;
  page.localInterrupted = null;
  page.localApprovals = [];
  page.localInputs = [];
  page.messages = [];
  stopped = false;
  page.handleLocalEvent({
    kind: 'approval.requested', runId: 'run_tui', approvalId: 'apr_tui',
    capability: 'shell.exec', summary: 'from TUI', external: true,
  }, 'req_old');
  assert.equal(page.currentRunId, 'run_tui');
  assert.equal(page.localApprovals.length, 1);
  assert.equal(page.streaming, true);
  page.handleLocalEvent({ kind: 'approval.resolved', runId: 'run_tui', approvalId: 'apr_tui', decision: 'allow' }, 'req_old');
  assert.equal(page.localApprovals.length, 0, 'TUI approval decisions must dismiss CR cards');
  page.handleLocalEvent({
    kind: 'run.event', runId: 'run_tui', requestId: 'req_tui', sequence: 49,
    event: { type: 'user.input', payload: { text: 'tui prompt' } },
  }, 'req_old');
  assert.equal(page.messages.at(-1).role, 'user');
  assert.equal(page.messages.at(-1).content, 'tui prompt');
  page.handleLocalEvent({
    kind: 'run.event', runId: 'run_tui', requestId: 'req_tui', sequence: 50,
    event: { type: 'assistant.delta', payload: { text: 'tui answer' } },
  }, 'req_old');
  assert.equal(page.currentRequestId, 'req_tui');
  assert.equal(page.messages.at(-1).role, 'assistant');
  assert.equal(page.messages.at(-1).content, 'tui answer');
  page.handleLocalEvent({
    kind: 'run.status', runId: 'run_tui', requestId: 'req_tui', status: 'succeeded', external: true,
  }, 'req_old');
  assert.equal(page.streaming, false);
  assert.equal(stopped, false, 'external terminal status must keep the session stream open');
  } finally {
    realSetStreaming.call(page, false);
    page.setStreaming = stubSetStreaming;
  }

  // Permission changes made in ba are reflected in the CR selector.
  const permissionNode = { value: 'default' };
  context.document.getElementById = (id) => (id === 'baPermission' ? permissionNode : null);
  page.handleLocalEvent({ kind: 'permission.changed', permissionMode: 'acceptEdits', source: 'ba' }, null);
  assert.equal(permissionNode.value, 'acceptEdits');
  context.document.getElementById = originalGetElementById;

  // Newly added transcript rows fade in once; existing rows do not re-animate.
  page.messages = [
    { role: 'user', content: 'hi', _new: true },
    { role: 'reasoning', content: 'thought', _new: true },
  ];
  assert.match(page.messagesHtml(), /cr-fade-in/);
  page.messages = [{ role: 'user', content: 'hi' }];
  assert.doesNotMatch(page.messagesHtml(), /cr-fade-in/);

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

  // The polling snapshot must merge into existing row objects so tool cards,
  // image previews and expanded details keep their DOM identity.
  page._messageRowIds = new WeakMap();
  const userObj = {
    role: 'user', content: '看图',
    attachments: [{ id: 'att_x', kind: 'image', filename: 'a.png', mime: 'image/png', byte_size: 3, dataUrl: 'data:image/png;base64,AAAA' }],
  };
  const toolObj = {
    role: 'tool', tool_name: 'read_file', tool_call_id: 'c1', content: 'partial',
    tool_calls: { status: 'running', arguments: { path: 'a' } },
  };
  const assistantObj = { role: 'assistant', content: '' };
  page.messages = [userObj, toolObj, assistantObj];
  const beforeDisplay = page.displayMessages();
  assert.ok(beforeDisplay.every(message => Number.isInteger(message._rowId)));
  page.messages = page.reconcileLocalMessages([
    { role: 'user', content: '看图', attachments: [{ id: 'att_x', kind: 'image', filename: 'a.png', mime: 'image/png', byte_size: 3 }] },
    { role: 'tool', tool_name: 'read_file', tool_call_id: 'c1', content: 'done', tool_calls: { status: 'succeeded', arguments: { path: 'a' } }, connector_sequence: 5 },
    { role: 'assistant', content: '完整回答', connector_sequence: 6 },
  ]);
  assert.equal(page.messages.length, 3);
  assert.strictEqual(page.messages[0], userObj);
  assert.strictEqual(page.messages[1], toolObj);
  assert.strictEqual(page.messages[2], assistantObj);
  assert.equal(toolObj.content, 'done');
  assert.equal(toolObj.tool_calls.status, 'succeeded');
  assert.equal(assistantObj.content, '完整回答');
  assert.equal(userObj.attachments[0].dataUrl, 'data:image/png;base64,AAAA');
  const afterDisplay = page.displayMessages();
  assert.deepEqual(afterDisplay.slice(0, 2).map(message => message._rowId), beforeDisplay.map(message => message._rowId));
  assert.equal(afterDisplay.length, 3);

  // Optimistic tail rows not yet persisted are preserved, while a snapshot
  // assistant replaces the local placeholder instead of duplicating it.
  const pendingUser = { role: 'user', content: '排队的消息', _new: true };
  const pendingAssistant = { role: 'assistant', content: '', _new: true };
  page.messages = [userObj, assistantObj, pendingUser, pendingAssistant];
  page.messages = page.reconcileLocalMessages([
    { role: 'user', content: '看图', attachments: [{ id: 'att_x', kind: 'image', filename: 'a.png', mime: 'image/png', byte_size: 3 }] },
    { role: 'assistant', content: '完整回答', connector_sequence: 6 },
  ]);
  assert.strictEqual(page.messages[2], pendingUser);
  assert.strictEqual(page.messages[3], pendingAssistant);
  page.messages = page.reconcileLocalMessages([
    { role: 'user', content: '看图' },
    { role: 'assistant', content: '完整回答', connector_sequence: 6 },
    { role: 'user', content: '排队的消息', connector_sequence: 8 },
    { role: 'assistant', content: '排队后的回答', connector_sequence: 9 },
  ]);
  assert.equal(page.messages.filter(message => message.role === 'assistant').length, 2);
  assert.equal(page.messages.at(-1).content, '排队后的回答');

  // Switching to another idle local thread clears the previous thread's
  // streaming indicator instead of marking the new thread as running.
  page.mode = 'chat';
  page.runLocation = 'local';
  page.connectorId = 'conn_switch';
  page.connectorById = () => ({ id: 'conn_switch', online: true });
  page.activeId = 1;
  page.localThreadId = 1;
  page.streaming = true;
  page.messages = [{ role: 'user', content: 'still running' }];
  page.stopLocalEvents = () => {};
  page.syncRightPanel = () => {};
  page.setLoading = () => {};
  page.fadeThreadOut = async () => {};
  page.fadeThreadIn = () => {};
  page.renderAgentMode = () => {};
  page.renderWorkspaceSelection = () => {};
  page.renderConnectorStatus = () => {};
  page.connectLocalEvents = async () => {};
  page.refreshLocalPending = async () => {};
  page.loadHistory = async () => {};
  page.renderThread = () => {};
  page.setModel = () => {};
  page.setStreaming = (value) => { page.streaming = value; };
  context.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({
      id: 7, connectorId: 'conn_switch', daemonSessionId: 'ses_7', connectorSequence: 3,
      modelId: '', permissionMode: 'default', messages: [{ role: 'user', content: 'idle thread' }],
      latestRun: { request_id: 'req_done', status: 'succeeded' },
    }),
  });
  await page.loadLocalThread(7);
  assert.equal(page.activeId, 7);
  assert.equal(page.localThreadId, 7);
  assert.equal(page.streaming, false, 'an idle thread must not inherit the previous thread streaming state');
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].content, 'idle thread');

  console.log('Local transcript fallback: snapshot, suppression and completion verified.');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });