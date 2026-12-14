'use strict';

// Chat Completions 工具消息配对修复
//
// OpenAI 兼容上游要求：role='tool' 的消息必须紧邻在带对应 tool_calls 的
// assistant 消息之后，且每个 tool_call_id 都要有对应的工具结果消息。
// 客户端历史在上下文压缩后可能出现三类破口：
//   1. 孤儿工具结果：对应的工具调用已被丢弃，结果却还留着
//   2. 配对被拆开：工具调用与工具结果之间插入了其它消息
//   3. 调用缺结果：工具调用还在，但结果已被丢弃
// 三者都会让上游直接返回 400，且会话无法自愈。

/**
 * 收集一条 assistant 消息声明的 tool_call id。
 * @param {object} message
 * @returns {string[]}
 */
function toolCallIds(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return [];
  return message.tool_calls
    .map(call => call && typeof call === 'object' ? call.id : null)
    .filter(id => typeof id === 'string' && id.length > 0);
}

/**
 * 修复 Responses input 里的工具调用/结果配对。
 *
 * 原生 Responses 端点同样要求 function_call_output 必须有对应的 function_call，
 * 否则上游会拒绝整条请求。这里丢弃找不到调用方的孤儿输出。
 *
 * @param {Array} input - Responses input items
 * @returns {{ input: Array, droppedOrphanOutputs: number }}
 */
function repairResponsesInputPairing(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return { input, droppedOrphanOutputs: 0 };
  }

  const declaredCallIds = new Set();
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    if (item.type !== 'function_call' && item.type !== 'custom_tool_call') continue;
    const callId = item.call_id || item.id;
    if (typeof callId === 'string' && callId) declaredCallIds.add(callId);
  }

  const repaired = [];
  let droppedOrphanOutputs = 0;
  for (const item of input) {
    if (item && typeof item === 'object'
      && (item.type === 'function_call_output' || item.type === 'custom_tool_call_output')) {
      const callId = item.call_id;
      if (typeof callId !== 'string' || !callId || !declaredCallIds.has(callId)) {
        droppedOrphanOutputs += 1;
        continue;
      }
    }
    repaired.push(item);
  }

  return { input: repaired, droppedOrphanOutputs };
}

/**
 * 修复工具调用与工具结果的配对关系。
 *
 * - 丢弃找不到调用方的孤儿工具结果
 * - 把被其它消息拆开的工具结果重新挂回其调用方紧后
 * - 调用方缺少结果时补一条空结果，满足上游「每个 tool_call 都要有回应」的校验
 *
 * @param {Array} messages - Chat Completions messages
 * @returns {{ messages: Array, droppedOrphanTools: number, repairedPairs: number, filledMissingOutputs: number }}
 */
function repairToolPairing(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages, droppedOrphanTools: 0, repairedPairs: 0, filledMissingOutputs: 0 };
  }

  // 第一遍：收集各 assistant 声明的调用
  const declaredByIndex = new Map();
  const declaredCallIds = new Set();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    const ids = toolCallIds(message);
    if (!ids.length) continue;
    declaredByIndex.set(index, ids);
    for (const id of ids) declaredCallIds.add(id);
  }

  // 第二遍：建立 call_id → 工具结果消息 的映射。只有确实被 assistant 声明过
  // 的结果才算配对成功，其余都是孤儿结果。
  const resultByCallId = new Map();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== 'tool') continue;
    const callId = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
    if (!callId || !declaredCallIds.has(callId) || resultByCallId.has(callId)) continue;
    resultByCallId.set(callId, { message, index });
  }

  // 第三遍：重建消息序列。工具结果统一在其调用方之后输出，孤儿结果丢弃。
  const repaired = [];
  let droppedOrphanTools = 0;
  let repairedPairs = 0;
  let filledMissingOutputs = 0;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') {
      repaired.push(message);
      continue;
    }

    if (message.role === 'tool') {
      const callId = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
      if (!callId || !resultByCallId.has(callId)) {
        // 孤儿工具结果：上游会以「tool 必须回应 tool_calls」拒绝整条请求
        droppedOrphanTools += 1;
        continue;
      }
      // 该结果已由其调用方输出，避免重复
      continue;
    }

    repaired.push(message);

    const declaredIds = declaredByIndex.get(index);
    if (!declaredIds) continue;
    for (const callId of declaredIds) {
      const entry = resultByCallId.get(callId);
      if (!entry) {
        // 调用方缺结果：补一条空结果，否则上游报「tool_call 没有回应」
        repaired.push({ role: 'tool', tool_call_id: callId, content: '' });
        filledMissingOutputs += 1;
        continue;
      }
      if (entry.index !== index + 1) repairedPairs += 1;
      repaired.push(entry.message);
    }
  }

  return {
    messages: repaired,
    droppedOrphanTools,
    repairedPairs,
    filledMissingOutputs,
  };
}

module.exports = {
  repairToolPairing,
  repairResponsesInputPairing,
  toolCallIds,
};
