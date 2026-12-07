'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const toolGroupsSrc = fs.readFileSync(path.join(__dirname, '../../public/js/session-tool-groups.js'), 'utf8');
const sessionsSrc = fs.readFileSync(path.join(__dirname, '../../public/js/app/sessions.js'), 'utf8');

const sandbox = {
  window: {
    __CR_CONSOLE_PARTS: {},
    I18N: { lang: 'zh' },
  },
  t: (k) => k,
  escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  CRTime: { formatTime: (ts) => String(ts || '') },
  ModelIdentity: { session: () => '' },
  summarizeToolCall: (name) => name,
};
vm.createContext(sandbox);
vm.runInContext(toolGroupsSrc, sandbox);
vm.runInContext(sessionsSrc, sandbox);

const parts = sandbox.window.__CR_CONSOLE_PARTS;
parts._libIcon = () => '';
parts._formatBigNumber = (n) => String(n);

// 1. 工具分类与 commit hash 提取
{
  const grouped = sandbox.groupToolRuns([
    { type: 'tool_call', name: 'read_file', argsObj: { path: 'a.js' } },
    { type: 'tool_call', name: 'edit_file', argsObj: { path: 'a.js' } },
    { type: 'tool_call', name: 'grep_search', argsObj: { query: 'foo' } },
    { type: 'tool_call', name: 'run_command', argsObj: { CommandLine: 'git commit -m test' }, resultPreview: '[main 9f8e7d6] msg' },
    { type: 'tool_call', name: 'run_command', argsObj: { CommandLine: 'echo deadbeef12' }, resultPreview: 'id=deadbeef12' },
  ]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].type, 'summary');
  assert.equal(grouped[0].groups.read, 1);
  assert.equal(grouped[0].groups.write, 1);
  assert.equal(grouped[0].groups.search, 1);
  assert.equal(grouped[0].groups.commit, 1);
  assert.equal(grouped[0].groups.bash, 1);
  assert.deepEqual(Array.from(grouped[0].hashes), ['9f8e7d6']);
}

// 2. 空事件记录不渲染占位
{
  const emptyHtml = parts._renderTimelineRecord({ id: 1, ts: '2026-12-07T00:00:00Z', events: [] });
  assert.equal(emptyHtml, '');
}

// 3. 记录结构使用 <ul class="timeline-record-events"> 包裹事件，无非法 li > li
{
  const html = parts._renderTimelineRecord({
    id: 2,
    ts: '2026-12-07T00:00:00Z',
    model: 'gpt-5',
    tokens: 100,
    events: [
      { type: 'text', role: 'system', text: 'You are a helpful assistant.' },
      { type: 'session_start', event: 'session_start', text: 'session_start' },
      { type: 'text', role: 'user', text: '你好' },
    ],
  });
  assert.ok(html.includes('<li class="timeline-record">'));
  assert.ok(html.includes('<ul class="timeline-record-events">'));
  assert.ok(html.includes('class="system-block"'));
  assert.ok(html.includes('type-lifecycle type-session_start'));
  assert.ok(html.includes('会话开始'));
}

console.log('PASS session UI helper tests');
