'use strict';
const crypto = require('crypto');
const { parseMessagesToEvents, clientEventToTimeline, extractCwd, cleanDisplayText, truncStr, safeStringify, LIMIT_TEXT, LIMIT_TOOL_ARGS, LIMIT_TOOL_RESULT, LIMIT_THINKING, MAX_EVENTS_PER_RECORD } = require('./sessions-view-data');
function buildDetailRecords(rawRows) {
  let prevEvents = null; // 上一条记录的完整事件流
  const rawRecords = rawRows.map(row => {
    const events = parseMessagesToEvents(row.messages);
    // 列级 reasoning_content（响应侧思考）有而消息流里没有 thinking 时补充
    const reasoningHead = truncStr(String(row.reasoning_content || '').trim(), LIMIT_THINKING);
    if (reasoningHead && !events.some(e => e.type === 'thinking')) {
      events.unshift({ type: 'thinking', preview: reasoningHead, truncated: String(row.reasoning_content).length > LIMIT_THINKING });
    }
    // 响应正文（模型最终回复）作为 assistant 文本事件追加
    const responseText = truncStr(String(row.response || '').trim(), LIMIT_TEXT);
    if (responseText) {
      events.push({ type: 'text', role: 'assistant', text: responseText, truncated: String(row.response).length > LIMIT_TEXT });
    }
    // 跨请求增量去重：客户端每请求重放全量上下文，相邻记录的 events 有长公共前缀。
    // 只保留相对前一条记录新增的尾部事件；完全相同则 events 置空（前端跳过渲染）。
    let newEvents = events;
    if (prevEvents) {
      const ser = (e) => JSON.stringify(e);
      const a = events.map(ser);
      const b = prevEvents.map(ser);
      let common = 0;
      const maxCommon = Math.min(a.length, b.length);
      while (common < maxCommon && a[common] === b[common]) common++;
      // 公共前缀超过一半视为上下文重放，只展示新增尾部；否则保留全量（可能是并行请求）
      if (common >= Math.ceil(a.length / 2) || common === a.length) {
        newEvents = events.slice(common);
      }
    }
    prevEvents = events;
    const eventsTruncated = newEvents.length > MAX_EVENTS_PER_RECORD;
    if (eventsTruncated) newEvents = newEvents.slice(-MAX_EVENTS_PER_RECORD);

    return {
      id: row.id,
      ts: row.created_at,
      model: row.model_id || null,
      requested_model: row.requested_model ?? null,
      resolved_model: row.resolved_model ?? null,
      response_model: row.response_model ?? null,
      modelIdentities: [{ id: row.id, requested_model: row.requested_model ?? null, resolved_model: row.resolved_model ?? null, response_model: row.response_model ?? null }],
      tokens: Number(row.tokens_used || 0),
      cachedTokens: Number(row.cached_tokens || 0),
      latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
      harness: row.request_source,
      eventsCount: events.length,
      // 相同请求判定：只取 user 角色文本做指纹（模型回复每次措辞不同，不能参与）
      userFingerprint: crypto.createHash('sha256').update(
        JSON.stringify(events.filter(e => e.type === 'text' && e.role === 'user').map(e => e.text))
      ).digest('hex'),
      events: newEvents,
      eventsTruncated,
      // 上下文指示（压缩前的长度/字节数），压力曲线直读；未压缩记录为 null
      origCtxMsgs: row.orig_ctx_msgs == null ? null : Number(row.orig_ctx_msgs),
      origCtxBytes: row.orig_ctx_bytes == null ? null : Number(row.orig_ctx_bytes),
    };
  });

  // 相同请求合并：相邻记录 events 完全一致 → 视为同一次调用，
  // tokens/cachedTokens 累加进第一条并记 repeatCount，其余从返回中剔除
  const merged = [];
  for (const rec of rawRecords) {
    const last = merged[merged.length - 1];
    // 完全相同的请求（原始事件流 hash 一致）：并入前一条，tokens 累加
    if (last && rec.userFingerprint && rec.userFingerprint === last.userFingerprint) {
      last.modelIdentities.push(...rec.modelIdentities);
      last.tokens += rec.tokens;
      last.cachedTokens += rec.cachedTokens;
      last.repeatCount = (last.repeatCount || 1) + 1;
      continue;
    }
    merged.push(rec);
  }
  return merged;
}
module.exports = { buildDetailRecords };
