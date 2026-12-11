'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ConnectorHub } = require('../utils/agent-connector-hub');

function thread() {
  return {
    id: 41,
    user_id: 7,
    daemon_session_id: 'ses_recap',
    title: 'recap thread',
  };
}

test('a recap result suppresses the generic terminal notification for its run', () => {
  const hub = new ConnectorHub(null);
  const calls = [];
  hub._notifyHook = (event) => calls.push(event);

  hub._rememberRecap(41, 'run_1', 'completed', '修改完成并补了测试');
  hub._notifyRunTerminal(thread(), 'succeeded', 'run_1', 'req_1');
  assert.equal(calls.length, 0, 'the recap notification is authoritative');

  hub._notifyRunTerminal(thread(), 'succeeded', 'run_2', 'req_2');
  assert.equal(calls.length, 1, 'a run without a recap keeps the generic notification');
  assert.equal(calls[0].event, 'response_stop');
});

test('a new execution segment clears the stale recap marker', () => {
  const hub = new ConnectorHub(null);
  const calls = [];
  hub._notifyHook = (event) => calls.push(event);

  hub._rememberRecap(41, 'run_1', 'paused', '需要输入');
  hub.recapByRun.delete('41:run_1');
  hub._notifyRunTerminal(thread(), 'succeeded', 'run_1', 'req_2');
  assert.equal(calls.length, 1, 'a resumed run must still report its terminal state');
});
