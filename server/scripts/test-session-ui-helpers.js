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

// 1. 少于 3 次工具调用（即使加 tool_result 有 4 个事件）不折叠
{
  const grouped = sandbox.groupToolRuns([
    { type: 'tool_call', name: 'read_file', argsObj: { path: 'a.js' } },
    { type: 'tool_result', name: 'read_file', resultPreview: 'ok' },
    { type: 'tool_call', name: 'edit_file', argsObj: { path: 'a.js' } },
    { type: 'tool_result', name: 'edit_file', resultPreview: 'ok' },
  ]);
  assert.equal(grouped.length, 4);
  assert.ok(grouped.every(g => g.type === 'single'));
}

// 2. 工具分类、从 tool_result 提取 commit hash、错误计数与阿拉伯数字摘要
{
  const grouped = sandbox.groupToolRuns([
    { type: 'tool_call', name: 'read_file', argsObj: { path: 'a.js' } },
    { type: 'tool_result', name: 'read_file', resultPreview: 'ok' },
    { type: 'tool_call', name: 'edit_file', argsObj: { path: 'a.js' } },
    { type: 'tool_result', name: 'edit_file', is_error: true, resultPreview: 'failed' },
    { type: 'tool_call', name: 'run_command', argsObj: { CommandLine: 'rg foo src/' } },
    { type: 'tool_result', name: 'run_command', resultPreview: 'match' },
    { type: 'tool_call', name: 'run_command', argsObj: { CommandLine: 'cat README.md' } },
    { type: 'tool_result', name: 'run_command', resultPreview: 'content' },
    { type: 'tool_call', name: 'run_command', argsObj: { CommandLine: 'git commit -m test' } },
    { type: 'tool_result', name: 'run_command', resultPreview: '[main 9f8e7d6] msg' },
    { type: 'tool_call', name: 'run_command', argsObj: { CommandLine: 'echo deadbeef12' } },
    { type: 'tool_result', name: 'run_command', resultPreview: 'id=deadbeef12' },
  ]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].type, 'summary');
  assert.equal(grouped[0].toolCallCount, 6);
  assert.equal(grouped[0].errorCount, 1);
  assert.equal(grouped[0].groups.read, 2);
  assert.equal(grouped[0].groups.write, 1);
  assert.equal(grouped[0].groups.search, 1);
  assert.equal(grouped[0].groups.commit, 1);
  assert.equal(grouped[0].groups.bash, 1);
  assert.deepEqual(Array.from(grouped[0].hashes), ['9f8e7d6']);

  const sentence = sandbox.summarySentence(grouped[0].groups, grouped[0].hashes, sandbox.t, 0);
  assert.ok(sentence.includes('1 次文件'), sentence);
  assert.ok(sentence.includes('2 个文件'), sentence);
  assert.ok(sentence.includes('1 个文件'), sentence);
  assert.ok(sentence.includes('9f8e7d6'), sentence);
  assert.ok(sentence.includes('1 条命令'), sentence);
  assert.ok(!/[一两三四五六七八九]/.test(sentence), '应使用阿拉伯数字而非中文数字');

  const rowHtml = parts.renderToolSummaryRow(grouped[0]);
  assert.ok(rowHtml.includes('6 次操作'));
  assert.ok(rowHtml.includes('1 项失败'));
}

// 3. 连续纯 thinking 段（>=2）折叠为 thinking_summary
{
  const grouped = sandbox.groupToolRuns([
    { type: 'thinking', preview: 'step 1' },
    { type: 'thinking', preview: 'step 2' },
  ]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].type, 'thinking_summary');
}

// 4. 空事件记录不渲染占位，合法 ul > li 结构与生命周期事件渲染
{
  assert.equal(parts._renderTimelineRecord({ id: 1, ts: '2026-12-07T00:00:00Z', events: [] }), '');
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
