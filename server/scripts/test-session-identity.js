'use strict';

const assert = require('assert');
const {
  sessionKeyFor,
  extractEventIdentity,
  extractRequestIdentity,
} = require('../utils/session-identity');

const harnesses = ['claude_code', 'codex', 'grok', 'qwen_code', 'opencode', 'hermes', 'openclaw', 'deepseek_harness', 'blora_agent'];
for (const harness of harnesses) {
  const identity = extractEventIdentity({ harness, session_id: 'same-session' });
  assert.strictEqual(identity.harness, harness);
  assert.strictEqual(identity.confidence, 'high');
  assert.strictEqual(identity.logicalSessionKey, sessionKeyFor('same-session', harness));
}

const first = extractRequestIdentity({
  headers: { 'x-session-id': 'session-a' },
  body: { session_id: 'ignored-body' },
}, { requestSource: 'codex' });
assert.strictEqual(first.sessionId, 'session-a');
assert.strictEqual(first.sessionIdSource, 'header');
assert.notStrictEqual(first.logicalSessionKey, sessionKeyFor('session-b', 'codex'));
assert.strictEqual(
  extractRequestIdentity({ headers: {}, body: { sessionId: 'session-a' } }, { requestSource: 'codex' }).logicalSessionKey,
  first.logicalSessionKey,
);
assert.strictEqual(
  extractRequestIdentity({ headers: { 'thread-id': 'thread-a' }, body: {} }, { requestSource: 'codex' }).sessionId,
  'thread-a',
);
assert.strictEqual(
  extractRequestIdentity({ headers: {}, body: { session_key: 'openclaw:main:subagent:worker' } }, { requestSource: 'openclaw' }).sessionId,
  'openclaw:main:subagent:worker',
);
assert.notStrictEqual(
  extractRequestIdentity({ headers: {}, body: { session_id: 'same-session' } }, { requestSource: 'codex' }).logicalSessionKey,
  extractRequestIdentity({ headers: {}, body: { session_id: 'same-session' } }, { requestSource: 'grok' }).logicalSessionKey,
);

const parentChild = extractRequestIdentity({
  headers: {},
  body: { session_id: 'child', parent_session_id: 'parent', subagent_id: 'worker-1' },
}, { requestSource: 'openclaw' });
assert.strictEqual(parentChild.parentSessionId, 'parent');
assert.strictEqual(parentChild.subagentId, 'worker-1');
assert.notStrictEqual(parentChild.logicalSessionKey, parentChild.parentSessionKey);

const unknown = extractEventIdentity({ harness: 'hermes' });
assert.strictEqual(unknown.logicalSessionKey, null);
assert.strictEqual(unknown.confidence, 'unknown');

// 新增客户端会话头：不需要提示词或 UA 参与，直接按客户端声明的 ID 归属会话。
for (const [header, value] of [
  ['x-opencode-session', 'opencode-session'],
  ['x-claude-code-session-id', 'claude-session'],
  ['x-session-affinity', 'pi-affinity'],
  ['session_id', 'underscore-session'],
  ['x-conversation-id', 'workbuddy-session'],
  ['x-deepseek-harness-session-id', 'dsh-session'],
  ['agent-session-id', 'agent-session'],
  ['x-mavis-session-id', 'minimax-session'],
]) {
  const identity = extractRequestIdentity({ headers: { [header]: value }, body: {} }, { requestSource: 'opencode' });
  assert.strictEqual(identity.sessionId, value, header);
  assert.strictEqual(identity.sessionIdSource, 'header', header);
}

// Codex turn metadata / client_metadata 在缺少 header 时仍可恢复会话身份。
assert.strictEqual(
  extractRequestIdentity({
    headers: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'turn-thread', parent_thread_id: 'turn-parent' }) },
    body: {},
  }, { requestSource: 'codex' }).sessionId,
  'turn-thread',
);
const clientMetadataIdentity = extractRequestIdentity({
  headers: {},
  body: { client_metadata: { thread_id: 'metadata-thread', parent_thread_id: 'metadata-parent' } },
}, { requestSource: 'codex' });
assert.strictEqual(clientMetadataIdentity.sessionId, 'metadata-thread');
assert.strictEqual(clientMetadataIdentity.parentSessionId, 'metadata-parent');

// Claude Code body 的 metadata.user_id 旧版字符串格式。
const legacyClaude = extractRequestIdentity({
  headers: {},
  body: { metadata: { user_id: 'user_abcdef_account_account-uuid_session_legacy-session' } },
}, { requestSource: 'claude_code' });
assert.strictEqual(legacyClaude.sessionId, 'legacy-session');

console.log('All session identity assertions passed.');
