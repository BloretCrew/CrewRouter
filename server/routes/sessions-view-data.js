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

function pressureInfo(promptTokens, contextWindow = null) {
  const rawWindow = Number(contextWindow);
  const windowKnown = Number.isFinite(rawWindow) && rawWindow > 0;
  const windowTokens = windowKnown ? rawWindow : PRESSURE_WINDOW_TOKENS;
  const pct = (Number(promptTokens) || 0) / windowTokens * 100;
  return {
    level: pct >= PRESSURE_CRITICAL_PCT ? 'critical' : pct >= PRESSURE_WARNING_PCT ? 'warning' : 'ok',
    percent: Math.round(pct * 10) / 10,
    window: windowTokens,
    windowKnown,
  };
}

function pressureLevel(promptTokens, contextWindow = null) {
  return pressureInfo(promptTokens, contextWindow).level;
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
        for (const key of ['text', 'content', 'input_text', 'output_text']) {
          if (typeof part[key] === 'string') { out += `${part[key]}\n`; break; }
        }
      }
    }
    return out;
  }
  if (typeof content === 'object') {
    if (['image_url', 'image', 'input_image'].includes(content.type)) return '';
    if (Array.isArray(content.parts)) return contentToText(content.parts);
    for (const key of ['text', 'content', 'input_text', 'output_text']) {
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
  if (typeof messages === 'string' && messages.trim()) {
    const cleaned = cleanDisplayText(messages);
    if (cleaned) events.push({ type: 'text', role: 'user', text: truncStr(cleaned, LIMIT_TEXT), truncated: cleaned.length > LIMIT_TEXT });
    return events;
  }

  const end = Math.min(endIndex, list.length);
  for (let index = startIndex; index < end; index++) {
    const m = list[index];
    if (typeof m === 'string') {
      if (summaryOnly || indexOnly) continue;
      const cleaned = cleanDisplayText(m);
      if (cleaned) events.push({ type: 'text', role: 'user', text: truncStr(cleaned, LIMIT_TEXT), truncated: cleaned.length > LIMIT_TEXT });
      continue;
    }
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || '');
    if (indexOnly && role !== 'assistant' && role !== 'model') continue;

    // Responses API input/output item 结构
    if (m.type === 'function_call') {
      const name = m.name || m.function?.name || 'unknown';
      if (m.call_id || m.id) pendingToolNames[m.call_id || m.id] = name;
      if (!indexOnly) events.push({
        type: 'tool_call',
        name,
        argsPreview: truncStr(typeof m.arguments === 'string' ? m.arguments : safeStringify(m.arguments), LIMIT_TOOL_ARGS),
      });
      continue;
    }
    if (m.type === 'function_call_output') {
      if (!indexOnly) events.push({
        type: 'tool_result',
        name: pendingToolCallsLookup(m.call_id, pendingToolNames),
        is_error: m.is_error === true,
        resultPreview: truncStr(contentToText(m.output), LIMIT_TOOL_RESULT),
      });
      continue;
    }
    if (m.type === 'reasoning' || m.type === 'thinking') {
      if (summaryOnly || indexOnly) continue;
      const raw = String(m.text || contentToText(m.summary ?? m.content) || '').trim();
      if (raw) events.push({ type: 'thinking', preview: truncStr(raw, LIMIT_THINKING), truncated: raw.length > LIMIT_THINKING });
      continue;
    }
    if (m.type === 'message' && !role) {
      const messageRole = String(m.role || 'user');
      if (messageRole === 'system' || messageRole === 'developer') {
        if (summaryOnly) continue;
        const text = cleanDisplayText(contentToText(m.content));
        if (text) events.push({ type: 'text', role: 'system', text: truncStr(text, LIMIT_TEXT), truncated: text.length > LIMIT_TEXT });
      } else if (messageRole === 'assistant') {
        const cleaned = indexOnly ? '' : cleanDisplayText(contentToText(m.content));
        if (cleaned) events.push({ type: 'text', role: 'assistant', text: truncStr(cleaned, LIMIT_TEXT), truncated: cleaned.length > LIMIT_TEXT });
      } else if (!summaryOnly || !indexOnly) {
        const cleaned = cleanDisplayText(contentToText(m.content));
        if (cleaned) events.push({ type: 'text', role: 'user', text: truncStr(cleaned, LIMIT_TEXT), truncated: cleaned.length > LIMIT_TEXT });
      }
      continue;
    }

    // Gemini contents: { role: 'user' | 'model', parts: [...] }
    if (Array.isArray(m.parts)) {
      const geminiRole = role === 'model' ? 'assistant' : role;
      if (geminiRole === 'assistant') {
        if (!summaryOnly && !indexOnly && m.reasoning_content) {
          const raw = String(m.reasoning_content).trim();
          if (raw) events.push({ type: 'thinking', preview: truncStr(raw, LIMIT_THINKING), truncated: raw.length > LIMIT_THINKING });
        }
        for (const part of m.parts) {
          if (!part || typeof part !== 'object') continue;
          if (part.thought === true && typeof part.text === 'string' && part.text.trim()) {
            if (!summaryOnly && !indexOnly) {
              events.push({ type: 'thinking', preview: truncStr(part.text.trim(), LIMIT_THINKING), truncated: part.text.length > LIMIT_THINKING });
            }
            continue;
          }
          if (part.functionCall) {
            const call = part.functionCall;
            const name = call.name || 'unknown';
            if (call.id) pendingToolNames[call.id] = name;
            if (indexOnly) continue;
            const args = call.args;
            const event = {
              type: 'tool_call',
              name,
              argsPreview: truncStr(typeof args === 'string' ? args : safeStringify(args), LIMIT_TOOL_ARGS),
            };
            if (!summaryOnly) {
              event.argsObj = args && typeof args === 'object' ? args : null;
            }
            events.push(event);
            continue;
          }
          if (typeof part.text === 'string' && part.text) {
            const cleaned = indexOnly ? '' : cleanDisplayText(part.text);
            if (cleaned) events.push({ type: 'text', role: geminiRole, text: truncStr(cleaned, LIMIT_TEXT), truncated: cleaned.length > LIMIT_TEXT });
          }
        }
        continue;
      }
      for (const part of m.parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.functionResponse) {
          const response = part.functionResponse;
          const text = typeof response.response === 'string' ? response.response : safeStringify(response.response);
          const isError = response.response && typeof response.response === 'object' && response.response.error != null;
          if (!indexOnly) events.push({
            type: 'tool_result',
            name: response.name || pendingToolCallsLookup(response.id, pendingToolNames),
            is_error: isError,
            resultPreview: truncStr(text, LIMIT_TOOL_RESULT),
          });
          continue;
        }
        if (typeof part.text === 'string' && part.text) {
          const cleaned = cleanDisplayText(part.text);
          if (cleaned) events.push({ type: 'text', role: geminiRole === 'system' ? 'system' : 'user', text: truncStr(cleaned, LIMIT_TEXT), truncated: cleaned.length > LIMIT_TEXT });
        }
      }
      continue;
    }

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
    if (typeof m === 'string') continue;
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
    const role = String(message.role === 'model' ? 'assistant' : message.role || '');
    if (role === 'assistant' && (countTools || (findLastTool && lastToolName === null))) {
      let nameInMessage = null;
      for (const { name } of assistantToolCalls(message)) {
        if (countTools) toolCallCount++;
        nameInMessage = name;
      }
      if (Array.isArray(message.parts)) {
        for (const part of message.parts) {
          const name = part?.functionCall?.name;
          if (!name) continue;
          if (countTools) toolCallCount++;
          nameInMessage = name;
        }
      }
      lastToolName ??= nameInMessage;
    }
    if (lastText === undefined && (role === 'user' || role === 'assistant')) {
      const content = message.content;
      const userBlocks = role === 'user' && Array.isArray(content) ? userContentBlocks(content) : null;
      const textSource = userBlocks ?? content ?? message.parts;
      const cleaned = cleanDisplayText(contentToText(textSource));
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

function isSystemTextEvent(event) {
  return Boolean(event && event.type === 'text' && event.role === 'system');
}

function appendResponseEvents(messageEvents, row) {
  let events = messageEvents;
  const reasoningText = String(row.reasoning_content || '').trim();
  const reasoningHead = truncStr(reasoningText, LIMIT_THINKING);
  const cleanedResponse = cleanDisplayText(String(row.response || ''));
  const responseText = truncStr(cleanedResponse, LIMIT_TEXT);
  if (!reasoningHead && !responseText) return events;

  events = events.slice();
  // 列级 reasoning_content 属于本条请求响应侧，放在请求消息流之后、最终回复之前，避免打断前缀匹配。
  if (reasoningHead && !messageEvents.some(e => e.type === 'thinking')) {
    events.push({ type: 'thinking', preview: reasoningHead, truncated: reasoningText.length > LIMIT_THINKING });
  }
  if (responseText) {
    events.push({ type: 'text', role: 'assistant', text: responseText, truncated: cleanedResponse.length > LIMIT_TEXT });
  }
  return events;
}

function matchCommonPrefix(events, previousEvents, previousSerialized, previousMsgCount) {
  const serialized = [];
  const getSerialized = (list, cache, idx) => {
    if (cache[idx] !== undefined) return cache[idx];
    const value = JSON.stringify(list[idx]);
    cache[idx] = value;
    return value;
  };
  let cur = 0;
  let prev = 0;
  while (cur < events.length && prev < previousEvents.length) {
    if (events[cur] === previousEvents[prev]) {
      serialized[cur] = previousSerialized[prev];
      cur++;
      prev++;
      continue;
    }
    const curSig = getSerialized(events, serialized, cur);
    const prevSig = getSerialized(previousEvents, previousSerialized, prev);
    if (curSig === prevSig) {
      cur++;
      prev++;
      continue;
    }
    // 客户端动态更新 system prompt 时，允许跳过开头变化的 system 事件继续对齐历史对话。
    if (cur === 0 && prev === 0 && isSystemTextEvent(events[0]) && isSystemTextEvent(previousEvents[0]) &&
        events.length > 1 && previousEvents.length > 1) {
      const nextCurSig = getSerialized(events, serialized, 1);
      const nextPrevSig = getSerialized(previousEvents, previousSerialized, 1);
      if (nextCurSig === nextPrevSig) {
        cur = 1;
        prev = 1;
        continue;
      }
    }
    // 上一条响应侧补充的 thinking 未被客户端回传到下一条 messages 时，跳过该 thinking 继续对齐回复。
    if (prev >= previousMsgCount && previousEvents[prev]?.type === 'thinking' &&
        prev + 1 < previousEvents.length &&
        curSig === getSerialized(previousEvents, previousSerialized, prev + 1)) {
      prev++;
      continue;
    }
    break;
  }
  return { common: cur, serialized };
}

function isSameMessageEvents(current, previous, currentSerialized, previousSerialized) {
  if (current.length !== previous.length) return false;
  for (let i = 0; i < current.length; i++) {
    if (current[i] === previous[i]) continue;
    const curSig = currentSerialized[i] ?? JSON.stringify(current[i]);
    const prevSig = previousSerialized[i] ?? JSON.stringify(previous[i]);
    if (curSig !== prevSig) return false;
  }
  return true;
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
  let previousMsgCount = 0;
  let lastMessageEvents = null;
  let lastMessageSerialized = [];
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
    const events = appendResponseEvents(messageEvents, row);
    // 跨请求增量去重：客户端每请求重放全量上下文，相邻记录的 events 有长公共前缀。
    // 只保留相对前一条记录新增的尾部事件；完全相同则 events 置空（前端跳过渲染）。
    const { common, serialized } = matchCommonPrefix(events, previousEvents, previousSerialized, previousMsgCount);
    const matchedOnlySingleSystem = common === 1 && isSystemTextEvent(events[0]);
    const hasMeaningfulOverlap = common > 0 && (!matchedOnlySingleSystem || previousEvents.length === 1);
    const start = hasMeaningfulOverlap ? common : 0;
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
      cacheCreationTokens: Number(row.cache_creation_tokens || 0),
      reasoningTokens: Number(row.reasoning_tokens || 0),
      promptTokens: Number(row.prompt_tokens || 0),
      completionTokens: Number(row.completion_tokens || 0),
      cost: row.cost == null ? null : Number(row.cost),
      providerId: row.provider_id || null,
      providerName: row.provider_name || null,
      requestType: row.request_type || null,
      ttftMs: row.ttft_ms == null ? null : Number(row.ttft_ms),
      e2eMs: row.e2e_ms == null ? null : Number(row.e2e_ms),
      upstreamFirstByteMs: row.upstream_first_byte_ms == null ? null : Number(row.upstream_first_byte_ms),
      errorMessage: row.error_message || null,
      requestSemantics: row.request_semantics || null,
      callPurpose: row.call_purpose || null,
      contextWindow: row.context_window == null ? null : Number(row.context_window),
      latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
      harness: row.request_source,
      eventsCount: events.length,
      // 相同请求判定：保留 userFingerprint 字段以兼容契约，实际合并要求整个请求侧消息流完全一致，避免吞掉工具调用循环。
      userFingerprint,
      events: newEvents,
      eventsTruncated,
      // 上下文指示（压缩前的长度/字节数），压力曲线直读；未压缩记录为 null
      origCtxMsgs: row.orig_ctx_msgs == null ? null : Number(row.orig_ctx_msgs),
      origCtxBytes: row.orig_ctx_bytes == null ? null : Number(row.orig_ctx_bytes),
    };
    if ((row.context_window || row.prompt_tokens != null) && typeof pressureInfo === 'function') {
      const info = pressureInfo(row.prompt_tokens, row.context_window);
      record.contextPressure = info;
      record.pressureLevel = info.level;
      record.contextPercent = info.percent;
      record.contextWindowKnown = info.windowKnown;
    }
    const last = merged.at(-1);
    const sameRequest = last && lastMessageEvents !== null &&
      isSameMessageEvents(messageEvents, lastMessageEvents, serialized, lastMessageSerialized);
    previousEvents = events;
    previousSerialized = serialized;
    previousMsgCount = messageEvents.length;
    if (sameRequest) {
      last.modelIdentities.push(...record.modelIdentities);
      last.tokens += record.tokens;
      last.cachedTokens += record.cachedTokens;
      last.repeatCount = (last.repeatCount || 1) + 1;
      continue;
    }
    lastMessageEvents = messageEvents;
    lastMessageSerialized = serialized.slice(0, messageEvents.length);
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

module.exports = { DEFAULT_DAYS, MAX_DAYS, SEARCH_MAX_DAYS, DEFAULT_PAGE_SIZE, DETAIL_PAGE_SIZE, MAX_PAGE_SIZE, PRESSURE_WINDOW_TOKENS, PRESSURE_WARNING_PCT, PRESSURE_CRITICAL_PCT, LIMIT_TEXT, LIMIT_TOOL_ARGS, LIMIT_TOOL_RESULT, LIMIT_THINKING, MAX_EVENTS_PER_RECORD, clientEventToTimeline, daysParam, searchDaysParam, pageParams, hasMoreCursorPage, hasMoreCompressedSlice, buildDetailNextCursor, truncStr, pressureLevel, pressureInfo, HIDDEN_BLOCKS, stripInjectedBlocks, cleanDisplayText, contentToText, parseMessagesToEvents, pendingToolCallsLookup, safeStringify, extractCwd, readMessagePreview, escapeLike, buildExcerpt, buildDetailRecords, createSessionDigest, buildSessionDigest, SESSION_KEY_SQL };
