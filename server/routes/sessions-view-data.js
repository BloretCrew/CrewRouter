'use strict';
const crypto = require('crypto');
const { SESSION_KEY_SQL } = require('../utils/usage-session-sql');
const { SEARCH_EXCERPT_RADIUS } = require('./sessions-view/search-limits');

const DEFAULT_DAYS = 7;

const MAX_DAYS = 90;

const SEARCH_MAX_DAYS = 7;

const DEFAULT_PAGE_SIZE = 20;

const DETAIL_PAGE_SIZE = 10;

const MAX_PAGE_SIZE = 50;

const PRESSURE_WINDOW_TOKENS = 131072;

const PRESSURE_WARNING_PCT = 85;

const PRESSURE_CRITICAL_PCT = 93;

const LIMIT_TEXT = 2000;

const LIMIT_TOOL_ARGS = 500;

const LIMIT_TOOL_RESULT = 800;

const LIMIT_THINKING = 300;

const MAX_EVENTS_PER_RECORD = 120;

function clientEventToTimeline(row) {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const detail = payload.detail && typeof payload.detail === 'object' ? payload.detail : payload;
  const text = detail.text || detail.message || detail.preview || null;
  const typeMap = {
    tool_use: 'tool_call',
    tool_use_failure: 'tool_result',
    permission_denied: 'tool_result',
    prompt_submit: 'text',
    notification: 'text',
    response_stop: 'response_stop',
    response_stop_failure: 'response_stop',
    session_start: 'session_start',
    session_end: 'session_end',
    pre_compact: 'compact',
    post_compact: 'compact',
    subagent_start: 'subagent',
    subagent_stop: 'subagent',
  };
  const type = typeMap[row.event] || 'client_event';
  const event = { type, clientEvent: true, event: row.event, harness: row.harness };
  if (row.tool_name || detail.tool_name || detail.name) event.name = row.tool_name || detail.tool_name || detail.name;
  if (type === 'tool_call') event.argsPreview = truncStr(safeStringify(detail.input ?? detail.args ?? detail), LIMIT_TOOL_ARGS);
  if (type === 'tool_result') { event.is_error = row.event !== 'tool_use_failure' ? false : true; event.resultPreview = truncStr(String(text || detail.result || ''), LIMIT_TOOL_RESULT); }
  if (type === 'text') { event.role = row.event === 'prompt_submit' ? 'user' : 'system'; event.text = truncStr(String(text || row.event), LIMIT_TEXT); }
  if (type === 'compact') event.text = row.event;
  if (type === 'subagent') event.text = `${row.event}${row.session_id ? `: ${row.session_id}` : ''}`;
  if (type === 'client_event' || type === 'response_stop') event.text = row.event;
  return event;
}

function daysParam(value) {
  return Math.min(Math.max(parseInt(value, 10) || DEFAULT_DAYS, 1), MAX_DAYS);
}

function searchDaysParam(value) {
  return Math.min(Math.max(parseInt(value, 10) || DEFAULT_DAYS, 1), SEARCH_MAX_DAYS);
}

function pageParams(query, defaultSize) {
  const page = Math.min(Math.max(parseInt(query.page, 10) || 1, 1), Number.MAX_SAFE_INTEGER);
  const pageSize = Math.min(Math.max(parseInt(query.pageSize, 10) || defaultSize, 1), MAX_PAGE_SIZE);
  return { page, pageSize, offset: Math.min((page - 1) * pageSize, Number.MAX_SAFE_INTEGER) };
}

function hasMoreCursorPage(fetchedRowCount, pageSize) {
  return fetchedRowCount > pageSize;
}

function hasMoreCompressedSlice(sliceStart) {
  return sliceStart > 0;
}

function buildDetailNextCursor(hasMore, lastRecord) {
  return hasMore && lastRecord ? {
    beforeCreatedAt: lastRecord.created_at,
    beforeId: lastRecord.id,
  } : null;
}

function truncStr(value, max) {
  if (value == null) return '';
  const str = typeof value === 'string' ? value : String(value);
  return str.length > max ? str.slice(0, max) : str;
}

function pressureLevel(totalTokens) {
  const pct = (Number(totalTokens) || 0) / PRESSURE_WINDOW_TOKENS * 100;
  return pct >= PRESSURE_CRITICAL_PCT ? 'critical' : pct >= PRESSURE_WARNING_PCT ? 'warning' : 'ok';
}

const HIDDEN_BLOCKS = /<\/(system-reminder|task-notification|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr)>[\s\S]*?/g;

const [INJECTED_BLOCK_PATTERNS, LOWERCASE_INJECTED_BLOCK_PATTERNS] = ['gi', 'g'].map(flags =>
  ['system-reminder', 'task-notification', 'local-command-stdout', 'local-command-stderr'].map(tag => [
    new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, flags),
    new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*$`, flags),
  ])
);

function stripInjectedBlocks(text) {
  let t = String(text || '');
  for (const [closed, unclosed] of INJECTED_BLOCK_PATTERNS) {
    t = t.replace(closed, '').replace(unclosed, '');
  }
  return t.trim();
}

function cleanDisplayText(text) {
  let t = String(text || '');
  if (!/[<&]/.test(t)) return t.replace(/\n{3,}/g, '\n\n').trim();
  t = stripInjectedBlocks(t);
  // 成对隐藏块：从开标签到闭标签整体删除（含未闭合到结尾的情况）
  for (const [closed, unclosed] of LOWERCASE_INJECTED_BLOCK_PATTERNS) {
    t = t.replace(closed, '').replace(unclosed, '');
  }
  // 其余 XML 标签：剥壳留文（自闭合直接删）
  t = t.replace(/<[a-zA-Z][a-zA-Z0-9_-]*(?:\s[^>]*)?\/>/g, '');
  t = t.replace(/<\/[a-zA-Z][a-zA-Z0-9_-]*>/g, '');
  t = t.replace(/<[a-zA-Z][a-zA-Z0-9_-]*(?:\s[^>]*)?>/g, '');
  // 还原常见实体，避免注入块被编码后绕过上面的精确过滤
  t = t.replace(/&lt;\/?(?:system-reminder|task-notification|local-command-stdout|local-command-stderr)[^&]*&gt;[\s\S]*?(?:&lt;\/\s*(?:system-reminder|task-notification|local-command-stdout|local-command-stderr)\s*&gt;)?/gi, '');
  // 实体还原
  t = t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"');
  // 多余空行收敛
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

function contentToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'string') out += `${part}\n`;
      else if (part && typeof part === 'object') {
        if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') continue;
        for (const key of ['text', 'content', 'input_text']) {
          if (typeof part[key] === 'string') { out += `${part[key]}\n`; break; }
        }
      }
    }
    return out;
  }
  if (typeof content === 'object') {
    if (['image_url', 'image', 'input_image'].includes(content.type)) return '';
    for (const key of ['text', 'content', 'input_text']) {
      if (typeof content[key] === 'string') return content[key];
    }
  }
  try { return JSON.stringify(content); } catch { return ''; }
}

function isImageBlock(block) {
  return ['image_url', 'image', 'input_image'].includes(block?.type);
}

function userContentBlocks(content) {
  return content.filter(block => block && block.type !== 'tool_result');
}

function* assistantToolCalls(message) {
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === 'tool_use') yield { call: block, name: block.name || 'unknown', embedded: true };
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (call && typeof call === 'object') {
        yield { call, name: call.function?.name || call.name || 'unknown', embedded: false };
      }
    }
  }
}

function parseMessagesToEvents(messages, {
  startIndex = 0, endIndex = Infinity, pendingToolNames = Object.create(null), summaryOnly = false, indexOnly = false,
} = {}) {
  const events = [];
  const list = Array.isArray(messages) ? messages : [];

  const end = Math.min(endIndex, list.length);
  for (let index = startIndex; index < end; index++) {
    const m = list[index];
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || '');
    if (indexOnly && role !== 'assistant') continue;

    if (role === 'system' || role === 'developer') {
      if (summaryOnly) continue;
      const text = cleanDisplayText(contentToText(m.content));
      if (text) events.push({ type: 'text', role: 'system', text: truncStr(text, LIMIT_TEXT), truncated: text.length > LIMIT_TEXT });
      continue;
    }

    if (role === 'user') {
      if (Array.isArray(m.content)) {
        // Anthropic 风格：tool_result 块内嵌在 user 消息里
        for (const block of m.content) {
          if (block && block.type === 'tool_result') {
            events.push({
              type: 'tool_result',
              name: block.name || pendingToolNames[block.tool_use_id] || null,
              is_error: block.is_error === true,
              resultPreview: truncStr(contentToText(block.content), LIMIT_TOOL_RESULT),
            });
          }
        }
        const blocks = userContentBlocks(m.content);
        const cleaned = cleanDisplayText(contentToText(blocks));
        const attachments = summaryOnly ? [] : blocks.filter(isImageBlock).map(b => {
          const url = b.image_url?.url || (typeof b.image_url === 'string' ? b.image_url : '') || b.url;
          const source = b.source;
          // 只返回可安全内联的光栅图片；远程图片保留占位，避免自动请求第三方。
          const inline = source?.type === 'base64' ? `data:${source.media_type};base64,${source.data}` : url;
          const safe = typeof inline === 'string' && inline.length <= 2 * 1024 * 1024 && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\r\n]+$/.test(inline);
          return { type: 'image', url: safe ? inline : null };
        });
        if (cleaned || attachments.length) events.push({ type: 'text', role: 'user', text: truncStr(cleaned, LIMIT_TEXT), truncated: cleaned.length > LIMIT_TEXT, attachments });
      } else {
        const cleaned = cleanDisplayText(contentToText(m.content));
        if (cleaned) events.push({ type: 'text', role: 'user', text: truncStr(cleaned, LIMIT_TEXT), truncated: cleaned.length > LIMIT_TEXT });
      }
      continue;
    }

    if (role === 'tool') {
      const toolText = contentToText(m.content);
      const errSniff = /^\s*(Error|ERROR|Traceback|fatal:) /.test(toolText) || m.is_error === true;
      events.push({
        type: 'tool_result',
        name: m.name || pendingToolCallsLookup(m.tool_call_id, pendingToolNames),
        is_error: errSniff,
        resultPreview: truncStr(toolText, LIMIT_TOOL_RESULT),
      });
      continue;
    }

    if (role === 'assistant') {
      if (!summaryOnly && !indexOnly && m.reasoning_content) {
        const raw = String(m.reasoning_content).trim();
        if (raw) events.push({ type: 'thinking', preview: truncStr(raw, LIMIT_THINKING), truncated: raw.length > LIMIT_THINKING });
      }
      const cleanedA = indexOnly ? '' : cleanDisplayText(contentToText(m.content));
      if (cleanedA) {
        events.push({ type: 'text', role: 'assistant', text: truncStr(cleanedA, LIMIT_TEXT), truncated: cleanedA.length > LIMIT_TEXT });
      }
      for (const { call, name, embedded } of assistantToolCalls(m)) {
        if (call.id) pendingToolNames[call.id] = name;
        if (indexOnly) continue;
        const args = embedded ? call.input : call.function?.arguments ?? call.arguments ?? call.input;
        const event = {
          type: 'tool_call',
          name,
          argsPreview: truncStr(!embedded && typeof args === 'string' ? args : safeStringify(args), LIMIT_TOOL_ARGS),
        };
        if (!summaryOnly) {
          event.argsObj = null;
          if (args && typeof args === 'object') event.argsObj = args;
          else if (!embedded && typeof args === 'string') { try { event.argsObj = JSON.parse(args); } catch (_) {} }
        }
        events.push(event);
      }
      continue;
    }
  }
  return events;
}

function pendingToolCallsLookup(id, map) {
  return (id && map[id]) || null;
}

function safeStringify(value) {
  if (value == null) return '';
  try { return JSON.stringify(value); } catch { return ''; }
}

function extractCwd(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (const m of list) {
    const role = m && typeof m === 'object' ? String(m.role || '') : '';
    if (role !== 'system' && role !== 'developer') continue;
    const head = truncStr(contentToText(m && m.content), 4000);
    const patterns = [
      /<cwd>([\s\S]{1,200}?)<\/cwd>/i,
      /[Ww]orking [Dd]irectory[:：]\s*([^\n\r]{1,200})/,
      /当前工作目录[:：]\s*([^\n\r]{1,200})/,
    ];
    for (const pattern of patterns) {
      const matched = head.match(pattern);
      if (matched && matched[1]) return truncStr(matched[1].trim(), 200);
    }
    break; // 只看第一条 system 消息
  }
  return null;
}

function readMessagePreview(messages, { countTools, findLastTool }) {
  let toolCallCount = 0;
  let lastToolName = null;
  let lastText;
  if (!Array.isArray(messages)) return { toolCallCount, lastToolName, lastText };

  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || '');
    if (role === 'assistant' && (countTools || (findLastTool && lastToolName === null))) {
      let nameInMessage = null;
      for (const { name } of assistantToolCalls(message)) {
        if (countTools) toolCallCount++;
        nameInMessage = name;
      }
      lastToolName ??= nameInMessage;
    }
    if (lastText === undefined && (role === 'user' || role === 'assistant')) {
      const content = message.content;
      const userBlocks = role === 'user' && Array.isArray(content) ? userContentBlocks(content) : null;
      const cleaned = cleanDisplayText(contentToText(userBlocks ?? content));
      if (cleaned || userBlocks?.some(isImageBlock)) lastText = cleanDisplayText(truncStr(cleaned, LIMIT_TEXT));
    }
    if (lastText !== undefined && !countTools && (!findLastTool || lastToolName !== null)) break;
  }
  return { toolCallCount, lastToolName, lastText };
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, ch => `\\${ch}`);
}

function buildExcerpt(text, keyword) {
  const SEARCH_EXCERPT_MAX = 300;
  const SEARCH_MARK_START = '<<<MARK>>>';
  const SEARCH_MARK_END = '<<<END>>>';
  const raw = String(text || '');
  if (!raw || !keyword) return null;
  const kwPattern = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(kwPattern, 'giu');
  const hit = pattern.exec(raw);
  if (!hit) return null;

  const markerLength = SEARCH_MARK_START.length + SEARCH_MARK_END.length;
  const radius = Math.min(SEARCH_EXCERPT_RADIUS, Math.max(0,
    Math.floor((SEARCH_EXCERPT_MAX - markerLength - hit[0].length - 2) / 2)));
  let start = Math.max(0, hit.index - radius);
  let end = Math.min(raw.length, pattern.lastIndex + radius);
  // UTF-16 下标落在代理对中间时，将边界移入片段。
  if (start < hit.index && /[\uDC00-\uDFFF]/.test(raw[start])) start++;
  if (end > pattern.lastIndex && /[\uD800-\uDBFF]/.test(raw[end - 1])) end--;
  const prefix = start > 0 ? '…' : '';
  const suffix = end < raw.length ? '…' : '';
  const context = raw.slice(start, end);
  // 先预留正文，再按剩余空间添加成对标记。
  let remaining = SEARCH_EXCERPT_MAX - context.length - prefix.length - suffix.length;
  const highlighted = context.replace(pattern, match => {
    if (remaining < markerLength) return match;
    remaining -= markerLength;
    return SEARCH_MARK_START + match + SEARCH_MARK_END;
  });
  return prefix + highlighted + suffix;
}

function buildDetailRecords(rawRows) {
  let previousMessages = [];
  let messageEvents = [];
  let pendingToolNames = Object.create(null);
  let userTextHash = crypto.createHash('sha256').update('[');
  let hasUserText = false;
  let userFingerprint;
  let previousEvents = [];
  let previousSerialized = [];
  const merged = [];
  for (const row of rawRows) {
    const messages = Array.isArray(row.messages) ? row.messages : [];
    // 增量解码复用前缀消息对象。只有完整保留前一条上下文时才沿用工具调用索引。
    const extendsPrevious = previousMessages.length <= messages.length &&
      previousMessages.every((message, index) => message === messages[index]);
    if (!extendsPrevious) {
      pendingToolNames = Object.create(null);
      messageEvents = [];
      userTextHash = crypto.createHash('sha256').update('[');
      hasUserText = false;
      userFingerprint = undefined;
    }
    const startIndex = extendsPrevious ? previousMessages.length : 0;
    if (startIndex < messages.length) {
      const newMessageEvents = parseMessagesToEvents(messages, { startIndex, pendingToolNames });
      messageEvents = messageEvents.concat(newMessageEvents);
      // 保持与历史用户文本数组的 JSON 字节一致，复制哈希状态后再写入闭合括号。
      for (const event of newMessageEvents) {
        if (event.type !== 'text' || event.role !== 'user') continue;
        if (hasUserText) userTextHash.update(',');
        userTextHash.update(JSON.stringify(event.text));
        hasUserText = true;
        userFingerprint = undefined;
      }
    }
    userFingerprint ??= userTextHash.copy().update(']').digest('hex');
    previousMessages = messages;
    let events = messageEvents;
    // 列级 reasoning_content（响应侧思考）有而消息流里没有 thinking 时补充
    const reasoningHead = truncStr(String(row.reasoning_content || '').trim(), LIMIT_THINKING);
    if (reasoningHead && !events.some(e => e.type === 'thinking')) {
      events = [{ type: 'thinking', preview: reasoningHead, truncated: String(row.reasoning_content).length > LIMIT_THINKING }, ...events];
    }
    // 响应正文（模型最终回复）作为 assistant 文本事件追加
    const responseText = truncStr(String(row.response || '').trim(), LIMIT_TEXT);
    if (responseText) {
      events = events.concat({ type: 'text', role: 'assistant', text: responseText, truncated: String(row.response).length > LIMIT_TEXT });
    }
    // 跨请求增量去重：客户端每请求重放全量上下文，相邻记录的 events 有长公共前缀。
    // 只保留相对前一条记录新增的尾部事件；完全相同则 events 置空（前端跳过渲染）。
    const serialized = [];
    let common = 0;
    const maxCommon = Math.min(events.length, previousEvents.length);
    while (common < maxCommon) {
      if (events[common] === previousEvents[common]) {
        serialized.push(previousSerialized[common]);
        common++;
        continue;
      }
      const current = JSON.stringify(events[common]);
      serialized.push(current);
      const previous = previousSerialized[common] ?? JSON.stringify(previousEvents[common]);
      if (current !== previous) break;
      common++;
    }
    previousEvents = events;
    previousSerialized = serialized;
    const start = common >= Math.ceil(events.length / 2) ? common : 0;
    const eventsTruncated = events.length - start > MAX_EVENTS_PER_RECORD;
    const newEvents = events.slice(Math.max(start, events.length - MAX_EVENTS_PER_RECORD));

    const record = {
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
      userFingerprint,
      events: newEvents,
      eventsTruncated,
      // 上下文指示（压缩前的长度/字节数），压力曲线直读；未压缩记录为 null
      origCtxMsgs: row.orig_ctx_msgs == null ? null : Number(row.orig_ctx_msgs),
      origCtxBytes: row.orig_ctx_bytes == null ? null : Number(row.orig_ctx_bytes),
    };
    const last = merged.at(-1);
    if (last?.userFingerprint === record.userFingerprint) {
      last.modelIdentities.push(...record.modelIdentities);
      last.tokens += record.tokens;
      last.cachedTokens += record.cachedTokens;
      last.repeatCount = (last.repeatCount || 1) + 1;
      continue;
    }
    merged.push(record);
  }
  return merged;
}

function createSessionDigest() {
  const half = 15000;
  let first = '';
  let tail = [];
  let tailStart = 0;
  let tailLength = 0;
  let length = 0;
  const recentTools = [];
  function append(text) {
    const part = length ? `\n${text}` : text;
    if (first.length < half) first += part.slice(0, half - first.length);
    tail.push(part);
    tailLength += part.length;
    // 保留覆盖摘要末尾的完整片段，在输出时一次拼接和裁切。
    while (tailLength - tail[tailStart].length >= half) {
      tailLength -= tail[tailStart].length;
      tail[tailStart++] = '';
    }
    if (tailStart >= 256) {
      tail = tail.slice(tailStart);
      tailStart = 0;
    }
    length += part.length;
  }
  function add(events) {
    for (const e of events || []) {
      if (e.type === 'text' && (e.role === 'user' || e.role === 'assistant')) {
        append(`${e.role === 'user' ? '[用户]' : '[助手]'} ${cleanDisplayText(String(e.text || '')).slice(0, 1500)}`);
      } else if (e.type === 'tool_call') {
        append(`[工具调用] ${String(e.name || 'unknown').slice(0, 100)}: ${cleanDisplayText(String(e.argsPreview || '')).slice(0, 200)}`);
      } else if (e.type === 'tool_result') {
        recentTools.push(e);
        if (recentTools.length > 5) recentTools.shift();
      }
    }
  }
  function finish() {
    const selectedTools = recentTools.filter(event => event.is_error).concat(recentTools.filter(event => !event.is_error));
    for (const e of selectedTools) {
      const result = cleanDisplayText(String(e.resultPreview || '')).slice(0, LIMIT_TOOL_RESULT);
      if (result) append(`[工具结果${e.is_error ? '·错误' : ''}] ${String(e.name || 'unknown').slice(0, 100)}: ${result}`);
    }
    if (length <= half) return first;
    const last = tail.slice(tailStart).join('').slice(-Math.min(half, length - half));
    if (length <= 2 * half) return first + last;
    return `${first}\n[……中间内容省略……]\n${last}`;
  }
  return { add, finish };
}

function buildSessionDigest(records) {
  const digest = createSessionDigest();
  for (const record of records) digest.add(record.events);
  return digest.finish();
}

module.exports = { DEFAULT_DAYS, MAX_DAYS, SEARCH_MAX_DAYS, DEFAULT_PAGE_SIZE, DETAIL_PAGE_SIZE, MAX_PAGE_SIZE, PRESSURE_WINDOW_TOKENS, PRESSURE_WARNING_PCT, PRESSURE_CRITICAL_PCT, LIMIT_TEXT, LIMIT_TOOL_ARGS, LIMIT_TOOL_RESULT, LIMIT_THINKING, MAX_EVENTS_PER_RECORD, clientEventToTimeline, daysParam, searchDaysParam, pageParams, hasMoreCursorPage, hasMoreCompressedSlice, buildDetailNextCursor, truncStr, pressureLevel, HIDDEN_BLOCKS, stripInjectedBlocks, cleanDisplayText, contentToText, parseMessagesToEvents, pendingToolCallsLookup, safeStringify, extractCwd, readMessagePreview, escapeLike, buildExcerpt, buildDetailRecords, createSessionDigest, buildSessionDigest, SESSION_KEY_SQL };
