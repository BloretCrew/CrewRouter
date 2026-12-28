'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CATEGORY,
  classifyHookEvent,
  formatHookEvent,
  formatDigest,
  messageLabel,
  toolLabel,
  clampTitle,
  sessionTitleFromSummary,
  sessionTitleFromPrompt,
} = require('../utils/hook-notify-format');

test('classifies completion, attention, error and activity events', () => {
  assert.equal(classifyHookEvent({ event: 'response_stop' }), CATEGORY.COMPLETED);
  assert.equal(classifyHookEvent({ event: 'permission_denied' }), CATEGORY.ATTENTION);
  assert.equal(classifyHookEvent({ event: 'tool_use_failure' }), CATEGORY.ERROR);
  assert.equal(classifyHookEvent({ event: 'response_stop_failure' }), CATEGORY.ERROR);
  assert.equal(classifyHookEvent({ event: 'notification', detail: { notificationType: 'elicitation_dialog' } }), CATEGORY.ATTENTION);
  assert.equal(classifyHookEvent({ event: 'notification', detail: { notificationType: 'permission_prompt' } }), CATEGORY.ATTENTION);
  assert.equal(classifyHookEvent({ event: 'notification', detail: { notificationType: 'agent_error' } }), CATEGORY.ERROR);
  assert.equal(classifyHookEvent({ event: 'notification', detail: { notificationType: 'idle_prompt' } }), CATEGORY.ACTIVITY);
  assert.equal(classifyHookEvent({ event: 'tool_use' }), CATEGORY.ACTIVITY);
  assert.equal(classifyHookEvent({ event: 'session_start' }), CATEGORY.ACTIVITY);
});

test('single event copy is Chinese and hides internal identifiers', () => {
  const completed = formatHookEvent({ harness: 'grok', event: 'response_stop', sessionId: '01a259e5-27be-7622-961b-d57bec214d8a' });
  assert.equal(completed.title, 'CrewRouter · Grok · 任务完成');
  assert.match(completed.body, /会话 01a259e5-27be-7622…/);
  assert.doesNotMatch(completed.title, /response_stop/);
  assert.doesNotMatch(completed.body, /session:/);

  const tool = formatHookEvent({ harness: 'claude_code', event: 'tool_use', toolName: 'run_terminal_command', sessionId: 'sess-123', cwd: '/data/CrewRouter' });
  assert.equal(tool.title, 'CrewRouter · Claude Code · 终端命令');
  assert.match(tool.body, /终端命令/);
  assert.match(tool.body, /目录：…/);
  assert.doesNotMatch(tool.title, /run_terminal_command/);
  assert.doesNotMatch(tool.body, /cwd:/);

  const attention = formatHookEvent({ harness: 'grok', event: 'notification', detail: { notificationType: 'elicitation_dialog', message: 'User question requested' } });
  assert.equal(attention.title, 'CrewRouter · Grok · 需要你处理');
  assert.match(attention.body, /需要你回答问题/);

  const error = formatHookEvent({ harness: 'grok', event: 'notification', detail: { notificationType: 'agent_error', message: 'API error (status 429 Too Many Requests): Service Unavailable' } });
  assert.equal(error.title, 'CrewRouter · Grok · 任务出错');
  assert.match(error.body, /请求过多/);
  assert.match(error.body, /HTTP 429/);
});

test('session title replaces the raw session id when available', () => {
  const completed = formatHookEvent({
    harness: 'grok',
    event: 'response_stop',
    sessionId: '01a259e5-27be-7622-961b-d57bec214d8a',
    sessionTitle: '修复通知标题只有会话 ID 的问题',
  });
  assert.equal(completed.body, '会话「修复通知标题只有会话 ID 的问题」已完成。');

  const attention = formatHookEvent({
    harness: 'grok',
    event: 'notification',
    sessionId: 'sess-123',
    sessionTitle: '重构通知系统',
    detail: { notificationType: 'permission_prompt' },
  });
  assert.equal(attention.body, '需要你确认权限\n会话「重构通知系统」');
  assert.doesNotMatch(attention.body, /sess-123/);
});

test('session titles come from the summary goal or the first user query', () => {
  assert.equal(
    sessionTitleFromSummary('## 分类标签\n修 Bug\n\n## 目标\n修复重复推送\n\n## 做了什么\n…'),
    '修复重复推送'
  );
  // Older cached summaries use a bold label on the same line as the goal.
  assert.equal(
    sessionTitleFromSummary('**目标**：执行任务书（20260825_taskbar_btn_task.md）'),
    '执行任务书（20260825_taskbar_btn_task.md）'
  );
  assert.equal(
    sessionTitleFromSummary('**目标**\n梳理保证用户唯一的机制'),
    '梳理保证用户唯一的机制'
  );
  assert.equal(sessionTitleFromSummary('z-ai/glm-5.3-flash · 11.0k tokens · 缓存'), '');
  assert.equal(
    sessionTitleFromPrompt('<user_info>OS Version: linux</user_info>\n<user_query>把通知里的会话 ID 换成标题</user_query>'),
    '把通知里的会话 ID 换成标题'
  );
  assert.equal(
    sessionTitleFromPrompt('# AGENTS.md instructions for /data/CrewRouter\n\n<INSTRUCTIONS>\n每次完成对话后都进行 Git 提交\n</INSTRUCTIONS>\n<environment_context><cwd>/data/CrewRouter</cwd></environment_context>'),
    ''
  );
  assert.equal(
    sessionTitleFromPrompt('<codex_internal_context source="runtime">内部上下文</codex_internal_context>'),
    ''
  );
  assert.equal(
    sessionTitleFromPrompt('<environment_context><cwd>/data/CrewRouter</cwd></environment_context>\n<user_query>只显示真实问题</user_query>'),
    '只显示真实问题'
  );
  assert.equal(sessionTitleFromPrompt('普通的一段提问，没有任何包装'), '普通的一段提问，没有任何包装');
  assert.equal(clampTitle('x'.repeat(100)).length, 41);
});

test('unknown English messages keep a Chinese prefix and stay bounded', () => {
  assert.equal(messageLabel('Waiting for your next prompt'), '等待你的下一步指示');
  assert.match(messageLabel('Some brand new upstream failure'), /^详情：Some brand new upstream failure/);
  assert.ok(messageLabel('x'.repeat(500)).length <= 170);
});

test('tool names map to Chinese labels', () => {
  assert.equal(toolLabel('run_terminal_command'), '终端命令');
  assert.equal(toolLabel('Bash'), '终端命令');
  assert.equal(toolLabel('Read'), '读取文件');
  assert.equal(toolLabel('WebSearch'), '联网搜索');
  assert.equal(toolLabel('CustomTool'), 'CustomTool');
});

test('digest matches the requested short format', () => {
  const digest = formatDigest([
    { harness: 'grok', category: CATEGORY.COMPLETED, count: 1 },
    { harness: 'grok', category: CATEGORY.ATTENTION, count: 2 },
    { harness: 'grok', category: CATEGORY.ERROR, count: 5 },
  ]);
  assert.equal(digest.title, 'CrewRouter · Grok 摘要');
  assert.equal(digest.body, '1 个任务完成，2 个问题待回复，5 个错误。');
  assert.deepEqual(digest.metadata.counts, { completed: 1, attention: 2, error: 5, activity: 0 });
});

test('digest groups multiple harnesses and ignores activity-only rows', () => {
  const digest = formatDigest([
    { harness: 'grok', category: CATEGORY.COMPLETED, count: 1 },
    { harness: 'claude_code', category: CATEGORY.ERROR, count: 2 },
    { harness: 'codex', category: CATEGORY.ACTIVITY, count: 40 },
  ]);
  assert.equal(digest.title, 'CrewRouter 任务摘要');
  assert.equal(digest.body, 'Grok：1 个任务完成\nClaude Code：2 个错误。');

  const activityOnly = formatDigest([{ harness: 'grok', category: CATEGORY.ACTIVITY, count: 99 }]);
  assert.equal(activityOnly, null);
});

test('digest includes actionable detail lines and tool-call counts', () => {
  const digest = formatDigest([
    {
      harness: 'grok',
      category: CATEGORY.COMPLETED,
      count: 1,
      last_event: { harness: 'grok', event: 'response_stop', sessionTitle: '修复通知中心' },
      first_event_at: '2026-12-28T10:00:00.000Z',
      last_event_at: '2026-12-28T10:00:00.000Z',
    },
    {
      harness: 'grok',
      category: CATEGORY.ATTENTION,
      count: 2,
      samples: [
        { harness: 'grok', event: 'notification', sessionTitle: '重构通知系统', detail: { notificationType: 'permission_prompt' } },
        { harness: 'grok', event: 'notification', sessionTitle: '重构通知系统', detail: { notificationType: 'permission_prompt' } },
      ],
    },
    {
      harness: 'grok',
      category: CATEGORY.ERROR,
      count: 1,
      last_event: { harness: 'grok', event: 'tool_use_failure', sessionTitle: '修复登录', detail: { message: 'HTTP 502' } },
    },
    { harness: 'grok', category: CATEGORY.ACTIVITY, count: 12 },
  ]);
  assert.equal(digest.title, 'CrewRouter · Grok 摘要');
  assert.match(digest.body, /^1 个任务完成，2 个问题待回复，1 个错误，12 次工具调用。/);
  assert.match(digest.body, /会话「重构通知系统」：需要你确认权限 × 2/);
  assert.match(digest.body, /会话「修复通知中心」已完成/);
  assert.match(digest.body, /HTTP 502/);
  assert.equal(digest.metadata.toolCalls, 12);
  assert.equal(digest.metadata.totalEvents, 16);
  assert.equal(digest.metadata.windowStart, '2026-12-28T10:00:00.000Z');
  assert.equal(digest.metadata.details.length, 3);
});

test('recap results drive the notification category and include the summary', () => {
  assert.equal(classifyHookEvent({ event: 'response_stop', detail: { recapStatus: 'completed' } }), CATEGORY.COMPLETED);
  assert.equal(classifyHookEvent({ event: 'notification', detail: { recapStatus: 'paused' } }), CATEGORY.ATTENTION);
  assert.equal(classifyHookEvent({ event: 'response_stop_failure', detail: { recapStatus: 'impossible' } }), CATEGORY.ERROR);

  const completed = formatHookEvent({
    harness: 'blora_agent',
    event: 'response_stop',
    sessionTitle: '修复登录',
    detail: { recapStatus: 'completed', summary: '修改了登录流程并补充测试' },
  });
  assert.equal(completed.title, 'CrewRouter · Blora Agent · 任务完成');
  assert.match(completed.body, /已完成/);
  assert.match(completed.body, /修改了登录流程并补充测试/);

  const paused = formatHookEvent({
    harness: 'blora_agent',
    event: 'notification',
    sessionTitle: '修复登录',
    detail: { recapStatus: 'paused', summary: '需要你提供 API key', notificationType: 'recap_paused' },
  });
  assert.equal(paused.title, 'CrewRouter · Blora Agent · 需要你处理');
  assert.match(paused.body, /任务已暂停/);
  assert.match(paused.body, /需要你提供 API key/);

  const impossible = formatHookEvent({
    harness: 'blora_agent',
    event: 'response_stop_failure',
    sessionTitle: '修复登录',
    detail: { recapStatus: 'impossible', summary: '要求与现有环境矛盾' },
  });
  assert.equal(impossible.title, 'CrewRouter · Blora Agent · 任务无法完成');
  assert.match(impossible.body, /要求与现有环境矛盾/);
});
