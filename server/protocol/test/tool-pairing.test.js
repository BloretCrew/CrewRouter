'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { repairToolPairing } = require('../tool-pairing');
const { repairResponsesInputPairing } = require('../tool-pairing');
const { convertResponsesInputToMessages } = require('../../routes/gateway/formats-responses');

function assistantCall(id) {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name: 'exec', arguments: '{}' } }],
  };
}

test('正常配对的消息保持原样', () => {
  const messages = [
    { role: 'user', content: 'hi' },
    assistantCall('c1'),
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ];
  const result = repairToolPairing(messages);
  assert.deepEqual(result.messages, messages);
  assert.equal(result.droppedOrphanTools, 0);
  assert.equal(result.repairedPairs, 0);
  assert.equal(result.filledMissingOutputs, 0);
});

test('同一 assistant 的批量工具结果保持连续', () => {
  const messages = [
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'exec', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'exec', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'a' },
    { role: 'tool', tool_call_id: 'c2', content: 'b' },
  ];
  const result = repairToolPairing(messages);
  assert.deepEqual(result.messages, messages);
});

test('丢弃没有调用方的孤儿工具结果', () => {
  const result = repairToolPairing([
    { role: 'user', content: 'hi' },
    { role: 'tool', tool_call_id: 'orphan', content: 'leftover' },
    assistantCall('c1'),
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ]);
  assert.equal(result.droppedOrphanTools, 1);
  assert.equal(result.messages.some(message => message.tool_call_id === 'orphan'), false);
  assert.deepEqual(result.messages.map(message => message.role), ['user', 'assistant', 'tool']);
});

test('丢弃没有 call_id 的工具结果', () => {
  const result = repairToolPairing([
    { role: 'user', content: 'hi' },
    { role: 'tool', content: 'no call id' },
  ]);
  assert.equal(result.droppedOrphanTools, 1);
  assert.deepEqual(result.messages.map(message => message.role), ['user']);
});

test('被插入消息拆开的工具结果重新挂回调用方紧后', () => {
  const result = repairToolPairing([
    { role: 'user', content: 'hi' },
    assistantCall('c1'),
    { role: 'user', content: 'interject' },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ]);
  assert.equal(result.repairedPairs, 1);
  assert.deepEqual(result.messages.map(message => message.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(result.messages[2].tool_call_id, 'c1');
});

test('调用方缺少结果时补一条空结果', () => {
  const result = repairToolPairing([
    { role: 'user', content: 'hi' },
    assistantCall('c1'),
  ]);
  assert.equal(result.filledMissingOutputs, 1);
  assert.equal(result.messages.length, 3);
  assert.equal(result.messages[2].role, 'tool');
  assert.equal(result.messages[2].tool_call_id, 'c1');
  assert.equal(result.messages[2].content, '');
});

test('Responses input 中的孤儿工具输出不会转成孤儿 tool 消息', () => {
  const messages = convertResponsesInputToMessages({
    input: [
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'custom_tool_call_output', call_id: 'call_orphan', output: 'leftover' },
      { type: 'custom_tool_call', call_id: 'call_ok', name: 'exec', input: 'await tools.exec_command({cmd:"ls"})' },
      { type: 'custom_tool_call_output', call_id: 'call_ok', output: 'ok' },
    ],
  });
  assert.equal(messages.some(message => message.tool_call_id === 'call_orphan'), false);
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'tool']);
  assert.equal(messages[2].tool_call_id, 'call_ok');
});

test('Responses input 中配对被拆开时结果回到调用方紧后', () => {
  const messages = convertResponsesInputToMessages({
    input: [
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'custom_tool_call', call_id: 'call_ok', name: 'exec', input: 'x' },
      { type: 'message', role: 'user', content: 'interject' },
      { type: 'custom_tool_call_output', call_id: 'call_ok', output: 'ok' },
    ],
  });
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(messages[2].tool_call_id, 'call_ok');
});

test('原生 Responses input 丢弃没有调用方的孤儿输出', () => {
  const result = repairResponsesInputPairing([
    { type: 'message', role: 'user', content: 'hi' },
    { type: 'function_call', call_id: 'call_a', name: 'exec', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_a', output: 'ok' },
    { type: 'function_call_output', call_id: 'call_lost', output: 'orphan' },
  ]);
  assert.equal(result.droppedOrphanOutputs, 1);
  assert.deepEqual(result.input.map(item => item.type), ['message', 'function_call', 'function_call_output']);
});

test('原生 Responses input 保留配对完整的调用与结果', () => {
  const input = [
    { type: 'message', role: 'user', content: 'hi' },
    { type: 'function_call', call_id: 'call_a', name: 'exec', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_a', output: 'ok' },
  ];
  const result = repairResponsesInputPairing(input);
  assert.equal(result.droppedOrphanOutputs, 0);
  assert.deepEqual(result.input, input);
});
