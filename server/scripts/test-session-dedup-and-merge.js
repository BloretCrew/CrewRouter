'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildDetailRecords } = require('../routes/sessions-view-data');

// 1. 工具调用循环（user 文本不变，但 messages 增加了 tool_call / tool_result）不得被误合并
{
  const m1 = [{ role: 'user', content: '查一下状态' }];
  const m2 = [
    ...m1,
    { role: 'assistant', tool_calls: [{ id: 'tc1', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
    { role: 'tool', tool_call_id: 'tc1', content: 'file content' },
  ];
  const m3 = [
    ...m2,
    { role: 'assistant', tool_calls: [{ id: 'tc2', function: { name: 'run_cmd', arguments: '{"cmd":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'tc2', content: 'ok' },
  ];
  const records = buildDetailRecords([
    { id: 1, tokens_used: 10, messages: m1, response: '' },
    { id: 2, tokens_used: 20, messages: m2, response: '' },
    { id: 3, tokens_used: 30, messages: m3, response: '已完成检查' },
  ]);
  assert.equal(records.length, 3, '工具调用循环中的每步请求都应保留，不能按 userFingerprint 吞掉');
  assert.equal(records[0].repeatCount, undefined);
  assert.equal(records[1].events.filter(e => e.type === 'tool_call').length, 1);
  assert.equal(records[1].events.filter(e => e.type === 'tool_result').length, 1);
  assert.equal(records[2].events.at(-1).text, '已完成检查');
}

// 2. Anthropic 风格 tool_result（内嵌在 user 消息中，无新增 user 文本）同样不得被误合并
{
  const m1 = [{ role: 'user', content: '执行任务' }];
  const m2 = [
    ...m1,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'bash', input: { cmd: 'pwd' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '/data' }] },
  ];
  const records = buildDetailRecords([
    { id: 10, tokens_used: 5, messages: m1 },
    { id: 11, tokens_used: 8, messages: m2, response: '当前目录是 /data' },
  ]);
  assert.equal(records.length, 2);
  assert.equal(records[1].events.some(e => e.type === 'tool_result' && e.name === 'bash'), true);
  assert.equal(records[1].events.at(-1).text, '当前目录是 /data');
}

// 3. 真正重复的请求（messages 完全相同）应合并并累加 repeatCount / tokens
{
  const msgs = [{ role: 'user', content: 'hello' }];
  const records = buildDetailRecords([
    { id: 20, tokens_used: 10, cached_tokens: 2, messages: msgs, response: 'hi 1' },
    { id: 21, tokens_used: 15, cached_tokens: 3, messages: JSON.parse(JSON.stringify(msgs)), response: 'hi 2' },
  ]);
  assert.equal(records.length, 1);
  assert.equal(records[0].repeatCount, 2);
  assert.equal(records[0].tokens, 25);
  assert.equal(records[0].cachedTokens, 5);
}

// 4. reasoning_content 与响应侧注入块不应打断跨请求前缀去重
{
  const m1 = [{ role: 'user', content: '第一轮提问' }];
  const m2 = [
    { role: 'user', content: '第一轮提问' },
    { role: 'assistant', content: '第一轮回答' },
    { role: 'user', content: '第二轮提问' },
  ];
  const records = buildDetailRecords([
    {
      id: 30,
      messages: m1,
      reasoning_content: '思考过程',
      response: '<system-reminder>hidden</system-reminder>\n\n第一轮回答',
    },
    {
      id: 31,
      messages: m2,
      response: '第二轮回答',
    },
  ]);
  assert.equal(records.length, 2);
  assert.deepEqual(
    records[1].events.map(e => e.text),
    ['第二轮提问', '第二轮回答'],
    '第二轮不应重复第一轮提问和第一轮回答'
  );
}

// 5. 动态 system prompt 变化时，不应导致历史对话全部重放
{
  const r1 = {
    id: 40,
    messages: [
      { role: 'system', content: 'now=10:00' },
      { role: 'user', content: '历史问题1' },
      { role: 'assistant', content: '历史回答1' },
    ],
  };
  const r2 = {
    id: 41,
    messages: [
      { role: 'system', content: 'now=10:01' },
      { role: 'user', content: '历史问题1' },
      { role: 'assistant', content: '历史回答1' },
      { role: 'user', content: '新问题2' },
    ],
    response: '新回答2',
  };
  const records = buildDetailRecords([r1, r2]);
  assert.equal(records.length, 2);
  assert.deepEqual(records[1].events.map(e => e.text), ['新问题2', '新回答2']);
}

// 6. 新请求事件数量超过旧上下文一半时，仍应正确裁掉公共前缀
{
  const base = [{ role: 'user', content: '开始' }];
  const next = [
    ...base,
    { role: 'assistant', content: '好的' },
    { role: 'assistant', tool_calls: [{ id: 'a1', function: { name: 't1', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a1', content: 'r1' },
    { role: 'assistant', tool_calls: [{ id: 'a2', function: { name: 't2', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a2', content: 'r2' },
  ];
  const records = buildDetailRecords([
    { id: 50, messages: base, response: '好的' },
    { id: 51, messages: next, response: '完成' },
  ]);
  assert.equal(records[1].events.some(e => e.text === '开始'), false);
  assert.equal(records[1].events.some(e => e.text === '好的'), false);
  assert.equal(records[1].events.at(-1).text, '完成');
}

// 7. 前端跨页去重逻辑（_dedupBoundaryRecord）验证
{
  const frontendSource = fs.readFileSync(path.join(__dirname, '../../public/js/app/sessions.js'), 'utf8');
  const startIdx = frontendSource.indexOf('_dedupBoundaryRecord(timeline, olderRecords, boundaryRecord) {');
  const endIdx = frontendSource.indexOf('_renderTimelineRecord(record) {', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, '应能定位 _dedupBoundaryRecord 方法');
  const methodSource = frontendSource.slice(startIdx, endIdx).trim().replace(/,\s*$/, '');
  const sandbox = { resultHtml: null };
  vm.runInNewContext(`
    const host = {
      _renderTimelineRecord(rec) { resultHtml = rec.events.map(e => e.text).join('|'); return '<li>' + resultHtml + '</li>'; },
      ${methodSource}
    };
    const timeline = { firstElementChild: { tagName: 'LI', classList: { contains: () => false }, outerHTML: '' } };
    const olderRecords = [
      { id: 1, events: [{ type: 'text', role: 'user', text: 'u1' }, { type: 'text', role: 'assistant', text: 'a1' }] },
      { id: 2, events: [{ type: 'text', role: 'user', text: 'u2' }, { type: 'text', role: 'assistant', text: 'a2' }] },
    ];
    const boundaryRecord = {
      id: 3,
      eventsTruncated: false,
      events: [
        { type: 'text', role: 'user', text: 'u1' },
        { type: 'text', role: 'assistant', text: 'a1' },
        { type: 'text', role: 'user', text: 'u2' },
        { type: 'text', role: 'assistant', text: 'a2' },
        { type: 'text', role: 'user', text: 'u3' },
      ],
    };
    host._dedupBoundaryRecord(timeline, olderRecords, boundaryRecord);
    globalThis.__actual = boundaryRecord.events.map(e => e.text);
    globalThis.__rendered = timeline.firstElementChild.outerHTML;
  `, sandbox);
  assert.deepEqual(Array.from(sandbox.__actual), ['u3']);
  assert.equal(sandbox.__rendered, '<li>u3</li>');
}

console.log('PASS session dedup and request merge tests');
