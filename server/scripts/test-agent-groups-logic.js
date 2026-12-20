'use strict';

// 群聊纯函数测试：触发解析与提示词构造。无外部依赖，可直接 `node --test` 运行。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  CLOUD_AGENT,
  normalizeMentionKey,
  parseMentions,
  resolveGroupTrigger,
  buildGroupSystemPrompt,
  buildGroupModelMessages
} = require('../utils/agent-group-logic');

test('normalizeMentionKey 去掉 @、空白并小写', () => {
  assert.equal(normalizeMentionKey(' @Blora '), 'blora');
  assert.equal(normalizeMentionKey('My Agent'), 'myagent');
  assert.equal(normalizeMentionKey(null), '');
});

test('parseMentions 按词边界匹配，不误伤邮箱/单词内部', () => {
  const agents = [{ mentionKey: 'blora' }, { mentionKey: 'helper' }];
  assert.deepEqual(parseMentions('hi @Blora please', agents).map(a => a.mentionKey), ['blora']);
  assert.deepEqual(parseMentions('@BLORA, @helper 看下', agents).map(a => a.mentionKey), ['blora', 'helper']);
  assert.deepEqual(parseMentions('email a@blora.com', agents).map(a => a.mentionKey), []);
  assert.deepEqual(parseMentions('foo@blora', agents).map(a => a.mentionKey), []);
  assert.deepEqual(parseMentions('@blora @blora 重复提及', agents).map(a => a.mentionKey), ['blora']);
  assert.deepEqual(parseMentions('@unknown hi', agents), []);
});

test('resolveGroupTrigger 遵循 mention / always 触发规则', () => {
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '大家好', agents: [CLOUD_AGENT] }), null);
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '@Blora 你好', agents: [CLOUD_AGENT] }).mentionKey, 'blora');
  assert.equal(resolveGroupTrigger({ triggerMode: 'always', text: '大家好', agents: [CLOUD_AGENT] }).mentionKey, 'blora');
  // always 优先选择 isDefault 的 Agent
  const agents = [{ mentionKey: 'a', isDefault: false }, { mentionKey: 'b', isDefault: true }];
  assert.equal(resolveGroupTrigger({ triggerMode: 'always', text: 'hi', agents }).mentionKey, 'b');
  // mention 模式按首次出现顺序选择
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '@a @b hi', agents }).mentionKey, 'a');
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '@b hi', agents }).mentionKey, 'b');
});

test('buildGroupSystemPrompt 包含群名、成员名与自定义提示词', () => {
  const prompt = buildGroupSystemPrompt({
    group: { name: '产品讨论', system_prompt: '回答尽量简洁' },
    members: [{ id: 1, username: 'alice' }, { id: 2, username: 'bob', display_name: 'Bob' }]
  });
  assert.match(prompt, /产品讨论/);
  assert.match(prompt, /@Blora/);
  assert.match(prompt, /群成员：alice、Bob/);
  assert.match(prompt, /回答尽量简洁/);
});

test('buildGroupModelMessages 标注发送者、合并相邻同角色并过滤非完整助手消息', () => {
  const messages = buildGroupModelMessages({
    group: { name: 'G' },
    members: [{ id: 1, username: 'alice' }, { id: 2, username: 'bob', display_name: 'Bob' }],
    messages: [
      { id: 1, sender_type: 'user', sender_user_id: 1, content: '大家好', status: 'complete' },
      { id: 2, sender_type: 'user', sender_user_id: 2, content: '@Blora 你好', status: 'complete' },
      { id: 3, sender_type: 'assistant', content: '旧回复', status: 'complete' },
      { id: 4, sender_type: 'user', sender_user_id: 1, content: '追问 @Blora', status: 'complete' },
      { id: 5, sender_type: 'assistant', content: '', status: 'failed' },
      { id: 6, sender_type: 'assistant', content: '半截', status: 'streaming' }
    ]
  });
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /【alice】大家好/);
  assert.match(messages[1].content, /【Bob】@Blora 你好/);
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[2].content, '旧回复');
  assert.equal(messages[3].role, 'user');
  assert.match(messages[3].content, /追问 @Blora/);
  assert.equal(messages.length, 4, 'failed/streaming 助手占位不应进入历史');
  for (let i = 1; i < messages.length; i += 1) {
    assert.notEqual(messages[i].role, messages[i - 1].role, '相邻消息角色应交替');
  }
});

test('buildGroupModelMessages 首条非 system 消息必须是 user', () => {
  const messages = buildGroupModelMessages({
    group: { name: 'G' },
    messages: [
      { id: 1, sender_type: 'assistant', content: '开场白', status: 'complete' },
      { id: 2, sender_type: 'user', sender_user_id: 9, content: '@Blora hi', status: 'complete' }
    ],
    members: []
  });
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /^【成员】/);
});

test('buildGroupModelMessages 按字符预算截断最旧历史但保留最后一条', () => {
  const many = [];
  for (let i = 1; i <= 20; i += 1) {
    many.push({ id: i, sender_type: 'user', sender_user_id: 1, content: `消息${i} ${'x'.repeat(50)}`, status: 'complete' });
  }
  const messages = buildGroupModelMessages({
    group: { name: 'G' },
    members: [{ id: 1, username: 'alice' }],
    messages: many,
    maxChars: 200
  });
  const users = messages.filter(message => message.role === 'user');
  assert.equal(users.length, 1, '超出预算的旧消息被丢弃前会先合并为同一条');
  assert.match(users[0].content, /消息20/);
  assert.ok(users[0].content.length <= 200 + 50, '最后一条消息必须保留');
});

test('resolveGroupTrigger 支持群内多个 Agent：@ 到哪个由哪个回复', () => {
  const agents = [
    { ...CLOUD_AGENT, id: 10 },
    { id: 11, kind: 'connector', mentionKey: 'coder', displayName: '代码助手', isDefault: false }
  ];
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '大家好', agents: null }), null);
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '@blora 你好', agents: null }).mentionKey, 'blora');
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '@Blora 你好', agents }).mentionKey, 'blora');
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '你好 @coder 看一下', agents }).id, 11);
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: '@blora 和 @coder 都看看', agents }).id, 10, '多个 @ 时按出现顺序取第一个');
  assert.equal(resolveGroupTrigger({ triggerMode: 'mention', text: 'email@coder.com', agents }), null, '邮箱地址里的 @ 不算提及');
  assert.equal(resolveGroupTrigger({ triggerMode: 'always', text: '普通消息', agents }).mentionKey, 'blora', 'always 默认仍由默认 Agent 回复');
});

test('parseMentions 对重复提及与大小写去重', () => {
  const agents = [{ mentionKey: 'coder' }, { mentionKey: 'blora' }];
  const matched = parseMentions('@Coder 帮我看，@coder 再看，@Blora 也来', agents);
  assert.deepEqual(matched.map(agent => agent.mentionKey), ['coder', 'blora']);
});
