'use strict';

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
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(query.pageSize, 10) || defaultSize, 1), MAX_PAGE_SIZE);
  return { page, pageSize, offset: (page - 1) * pageSize };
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

function stripInjectedBlocks(text) {
  let t = String(text || '');
  for (const tag of ['system-reminder', 'task-notification', 'local-command-stdout', 'local-command-stderr']) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'gi');
    const reOpen = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*$`, 'gi');
    t = t.replace(re, '').replace(reOpen, '');
  }
  return t.trim();
}

function cleanDisplayText(text) {
  let t = stripInjectedBlocks(text);
  // 成对隐藏块：从开标签到闭标签整体删除（含未闭合到结尾的情况）
  for (const tag of ['system-reminder', 'task-notification', 'local-command-stdout', 'local-command-stderr']) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g');
    const reOpen = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*$`, 'g');
    t = t.replace(re, '').replace(reOpen, '');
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

function parseMessagesToEvents(messages) {
  const events = [];
  const pendingToolNames = Object.create(null); // tool_call_id → name
  const list = Array.isArray(messages) ? messages : [];

  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || '');

    if (role === 'system' || role === 'developer') {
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
        const blocks = m.content.filter(b => b && b.type !== 'tool_result');
        const cleaned = cleanDisplayText(contentToText(blocks));
        const attachments = blocks.filter(b => ['image_url', 'image', 'input_image'].includes(b?.type)).map(b => {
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
      if (m.reasoning_content) {
        const raw = String(m.reasoning_content).trim();
        if (raw) events.push({ type: 'thinking', preview: truncStr(raw, LIMIT_THINKING), truncated: raw.length > LIMIT_THINKING });
      }
      const cleanedA = cleanDisplayText(contentToText(m.content));
      if (cleanedA) {
        events.push({ type: 'text', role: 'assistant', text: truncStr(cleanedA, LIMIT_TEXT), truncated: cleanedA.length > LIMIT_TEXT });
      }
      if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (block && block.type === 'tool_use') {
            if (block.id) pendingToolNames[block.id] = block.name || 'unknown';
            events.push({
              type: 'tool_call',
              name: block.name || 'unknown',
              argsPreview: truncStr(safeStringify(block.input), LIMIT_TOOL_ARGS),
              argsObj: (block.input && typeof block.input === 'object') ? block.input : null,
            });
          }
        }
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const name = tc.function?.name || tc.name || 'unknown';
          if (tc.id) pendingToolNames[tc.id] = name;
          const args = tc.function?.arguments ?? tc.arguments ?? tc.input;
          let argsObj = null;
          if (args && typeof args === 'object') argsObj = args;
          else if (typeof args === 'string') { try { argsObj = JSON.parse(args); } catch (_) {} }
          events.push({
            type: 'tool_call',
            name,
            argsPreview: truncStr(typeof args === 'string' ? args : safeStringify(args), LIMIT_TOOL_ARGS),
            argsObj,
          });
        }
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

const SESSION_KEY_SQL = "COALESCE(\n  NULLIF(u.plugin_meta->'session_identity'->>'logicalSessionKey', ''),\n  NULLIF(u.plugin_meta->'attribution'->>'sessionId', ''),\n  'unknown-v2:' || md5(COALESCE(u.id::text, 'unknown'))\n)";

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, ch => `\\${ch}`);
}

function buildExcerpt(text, lowerKeyword) {
  const raw = String(text || '');
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const idx = lower.indexOf(lowerKeyword);
  if (idx < 0) return null;
  const start = Math.max(0, idx - SEARCH_EXCERPT_RADIUS);
  const end = Math.min(raw.length, idx + lowerKeyword.length + SEARCH_EXCERPT_RADIUS);
  let excerpt = raw.slice(start, end);
  if (start > 0) excerpt = `…${excerpt}`;
  if (end < raw.length) excerpt = `${excerpt}…`;
  // 大小写不敏感替换命中词为标记（正则元字符已按字面转义）
  const kwPattern = lowerKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\module.exports = {');
  excerpt = excerpt.replace(new RegExp(kwPattern, 'gi'), m => `${SEARCH_MARK_START}${m}${SEARCH_MARK_END}`);
  // 双重保险：超长截断时避免把 MARK 标记切一半
  if (excerpt.length > SEARCH_EXCERPT_MAX) excerpt = excerpt.slice(0, SEARCH_EXCERPT_MAX);
  return excerpt;
}

function buildSessionDigest(records) {
  const parts = [];
  const toolResults = [];
  for (const rec of records) {
    for (const e of rec.events || []) {
      if (e.type === 'text' && (e.role === 'user' || e.role === 'assistant')) {
        parts.push(`${e.role === 'user' ? '[用户]' : '[助手]'} ${cleanDisplayText(String(e.text || '')).slice(0, 1500)}`);
      } else if (e.type === 'tool_call') {
        parts.push(`[工具调用] ${String(e.name || 'unknown').slice(0, 100)}: ${cleanDisplayText(String(e.argsPreview || '')).slice(0, 200)}`);
      } else if (e.type === 'tool_result') {
        toolResults.push(e);
      }
    }
  }
  const recentTools = toolResults.slice(-5);
  const errorTools = recentTools.filter(e => e.is_error);
  const normalTools = recentTools.filter(e => !e.is_error);
  const selectedTools = errorTools.concat(normalTools).slice(0, 5);
  for (const e of selectedTools) {
    const result = cleanDisplayText(String(e.resultPreview || '')).slice(0, LIMIT_TOOL_RESULT);
    if (result) parts.push(`[工具结果${e.is_error ? '·错误' : ''}] ${String(e.name || 'unknown').slice(0, 100)}: ${result}`);
  }
  let text = parts.join('\n');
  if (text.length > 30000) {
    const half = 15000;
    text = text.slice(0, half) + '\n[……中间内容省略……]\n' + text.slice(-half);
  }
  return text;
}

module.exports = { clientEventToTimeline, daysParam, searchDaysParam, pageParams, hasMoreCursorPage, hasMoreCompressedSlice, buildDetailNextCursor, truncStr, pressureLevel, stripInjectedBlocks, cleanDisplayText, contentToText, parseMessagesToEvents, pendingToolCallsLookup, safeStringify, extractCwd, escapeLike, buildExcerpt, buildSessionDigest, SESSION_KEY_SQL, DEFAULT_DAYS, MAX_DAYS, SEARCH_MAX_DAYS, DEFAULT_PAGE_SIZE, DETAIL_PAGE_SIZE, MAX_PAGE_SIZE };
