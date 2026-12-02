'use strict';
const INTERNAL_LLM_MAX_TOKENS = 8000;
const crypto = require('crypto');

const { pool } = require('../../models/database');

const { requireAuth } = require('../../middleware/auth');

const Logger = require('../../logger');

const config = require('../../config-loader');

const { expandSessionMessages } = require('../../utils/usage-compress');

const { getInternalAccessToken } = require('../../utils/internal-oauth');

const { resolveSummaryApiKeyId } = require('../../utils/model-selection');

const { formatSummaryError } = require('../../utils/summary-error');
const { SEARCH_EXCERPT_RADIUS } = require('./search-limits');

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

async function ensureClientEventsTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS client_events (
    id BIGSERIAL PRIMARY KEY, user_id INTEGER, harness TEXT NOT NULL, event TEXT NOT NULL,
    session_id TEXT, tool_name TEXT, cwd TEXT, ts TIMESTAMPTZ NOT NULL DEFAULT now(), payload JSONB DEFAULT '{}'::jsonb,
    logical_session_id TEXT, parent_session_id TEXT, session_id_source TEXT, session_confidence TEXT
  )`);
}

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

const { SESSION_KEY_SQL } = require('../../utils/usage-session-sql');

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

const HIDDEN_BLOCKS = /<\/(system-reminder|task-notification|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr)>[\s\S]*?/g;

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
        const blocks = m.content.filter(b => b && b.type !== 'tool_result');
        const cleaned = cleanDisplayText(contentToText(blocks));
        const attachments = summaryOnly ? [] : blocks.filter(b => ['image_url', 'image', 'input_image'].includes(b?.type)).map(b => {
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
      if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (block && block.type === 'tool_use') {
            if (block.id) pendingToolNames[block.id] = block.name || 'unknown';
            if (indexOnly) continue;
            events.push({
              type: 'tool_call',
              name: block.name || 'unknown',
              argsPreview: truncStr(safeStringify(block.input), LIMIT_TOOL_ARGS),
              ...(!summaryOnly && { argsObj: block.input && typeof block.input === 'object' ? block.input : null }),
            });
          }
        }
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const name = tc.function?.name || tc.name || 'unknown';
          if (tc.id) pendingToolNames[tc.id] = name;
          if (indexOnly) continue;
          const args = tc.function?.arguments ?? tc.arguments ?? tc.input;
          const event = {
            type: 'tool_call',
            name,
            argsPreview: truncStr(typeof args === 'string' ? args : safeStringify(args), LIMIT_TOOL_ARGS),
          };
          if (!summaryOnly) {
            event.argsObj = null;
            if (args && typeof args === 'object') event.argsObj = args;
            else if (typeof args === 'string') { try { event.argsObj = JSON.parse(args); } catch (_) {} }
          }
          events.push(event);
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

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, ch => `\\${ch}`);
}

function buildExcerpt(text, lowerKeyword) {
  const SEARCH_EXCERPT_MAX = 300;
  const SEARCH_MARK_START = '<<<MARK>>>';
  const SEARCH_MARK_END = '<<<END>>>';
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
  const kwPattern = lowerKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  excerpt = excerpt.replace(new RegExp(kwPattern, 'gi'), m => `${SEARCH_MARK_START}${m}${SEARCH_MARK_END}`);
  // 双重保险：超长截断时避免把 MARK 标记切一半
  if (excerpt.length > SEARCH_EXCERPT_MAX) excerpt = excerpt.slice(0, SEARCH_EXCERPT_MAX);
  return excerpt;
}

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

async function resolveSummaryTarget(userId, records) {
  const own = await pool.query(
    `SELECT ak.id, ak.current_model_id,
            (SELECT akm.model_id FROM api_key_models akm
              JOIN models m ON m.id = akm.model_id
             WHERE akm.api_key_id = ak.id AND akm.enabled IS DISTINCT FROM FALSE
             ORDER BY akm.sort_order ASC, akm.id ASC LIMIT 1) AS queued_model_id
       FROM api_keys ak
      WHERE ak.user_id = $1 AND ak.enabled = TRUE AND ak.name ILIKE 'crewrouter'
      ORDER BY ak.id ASC LIMIT 1`,
    [userId]
  );
  const ownKey = own.rows[0];
  if (ownKey) {
    const ownModelId = String(ownKey.queued_model_id || ownKey.current_model_id || '').trim();
    if (ownModelId) return { apiKeyId: Number(ownKey.id), modelId: ownModelId };
  }
  const apiKeyId = resolveSummaryApiKeyId(records);
  return { apiKeyId, modelId: await resolveSummaryModelId(apiKeyId) };
}

async function resolveSummaryModelId(apiKeyId) {
  if (!apiKeyId) return null;
  const queued = await pool.query(
    `SELECT akm.model_id FROM api_key_models akm
      JOIN models m ON m.id = akm.model_id
     WHERE akm.api_key_id = $1 AND akm.enabled IS DISTINCT FROM FALSE
     ORDER BY akm.sort_order ASC, akm.id ASC LIMIT 1`,
    [apiKeyId]
  );
  if (queued.rows[0]?.model_id) return String(queued.rows[0].model_id);
  const current = await pool.query('SELECT current_model_id FROM api_keys WHERE id = $1 AND enabled = TRUE LIMIT 1', [apiKeyId]);
  return current.rows[0]?.current_model_id ? String(current.rows[0].current_model_id) : null;
}

async function callInternalLLM(promptText, userId, apiKeyId = null, modelId = null) {
  // 用 OAuth access token 调用本地网关，避免读取 API Key 原文
  const accessToken = await getInternalAccessToken(userId, apiKeyId);
  const port = config.app?.port || 20003;
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`,
      'X-CrewRouter-Signature-Mode': 'header',
      'X-CrewRouter-Call-Purpose': 'session_summary',
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: promptText }],
      max_tokens: INTERNAL_LLM_MAX_TOKENS,
    }),
    signal: AbortSignal.timeout(120000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(formatSummaryError(j, res.status));
  const signatureHeader = res.headers.get('x-crewrouter-signature');
  const content = j.choices?.[0]?.message?.content || '';
  if (!content && signatureHeader) return '';
  return content;
}

function readWebStream(bodyStream) {
  const reader = bodyStream.getReader();
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => reader.read(),
        return: () => { reader.releaseLock(); return Promise.resolve({ done: true, value: undefined }); },
      };
    }
  };
}

async function* streamInternalLLM(promptText, userId, apiKeyId = null, modelId = null) {
  const accessToken = await getInternalAccessToken(userId, apiKeyId);
  const port = config.app?.port || 20003;
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`,
      'Accept': 'text/event-stream',
      // header 模式保证正文不包含签名，流式下也不会向正文注入任何内容
      'X-CrewRouter-Signature-Mode': 'header',
      'X-CrewRouter-Call-Purpose': 'session_summary',
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: promptText }],
      max_tokens: INTERNAL_LLM_MAX_TOKENS,
      stream: true,
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(formatSummaryError(j, res.status));
  }
  const decoder = new TextDecoder();
  let buf = '';
  let dataLines = [];
  const consumeLine = function* (raw) {
    const line = raw.replace(/\r$/, '');
    if (line === '') {
      if (!dataLines.length) return;
      const data = dataLines.join('\n').trim();
      dataLines = [];
      if (data === '[DONE]') return 'done';
      let j;
      try { j = JSON.parse(data); } catch (_) { return; }
      if (j.error) throw new Error(formatSummaryError(j, j.error?.code));
      const delta = j.choices?.[0]?.delta?.content;
      if (delta) yield delta;
      return;
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  };
  for await (const chunk of readWebStream(res.body)) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const raw of lines) {
      for (const value of consumeLine(raw)) { if (value === 'done') return; yield value; }
    }
  }
  buf += decoder.decode();
  if (buf) {
    for (const value of consumeLine(buf)) { if (value === 'done') return; yield value; }
  }
  for (const value of consumeLine('')) { if (value === 'done') return; yield value; }
}

function createSessionDigest() {
  const half = 15000;
  let first = '';
  let last = '';
  let length = 0;
  const recentTools = [];
  function append(text) {
    const part = length ? `\n${text}` : text;
    if (first.length < half) first += part.slice(0, half - first.length);
    last = (last + part).slice(-half);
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
    if (length <= 2 * half) return first + last.slice(2 * half - length);
    return `${first}\n[……中间内容省略……]\n${last}`;
  }
  return { add, finish };
}

function buildSessionDigest(records) {
  const digest = createSessionDigest();
  for (const record of records) digest.add(record.events);
  return digest.finish();
}

module.exports = { crypto, pool, requireAuth, Logger, config, expandSessionMessages, getInternalAccessToken, resolveSummaryApiKeyId, formatSummaryError, ensureClientEventsTable, clientEventToTimeline, daysParam, searchDaysParam, pageParams, hasMoreCursorPage, hasMoreCompressedSlice, buildDetailNextCursor, truncStr, pressureLevel, HIDDEN_BLOCKS, stripInjectedBlocks, cleanDisplayText, contentToText, parseMessagesToEvents, pendingToolCallsLookup, safeStringify, extractCwd, escapeLike, buildExcerpt, buildDetailRecords, resolveSummaryTarget, resolveSummaryModelId, callInternalLLM, readWebStream, streamInternalLLM, buildSessionDigest, createSessionDigest, SESSION_KEY_SQL, DEFAULT_DAYS, MAX_DAYS, SEARCH_MAX_DAYS, DEFAULT_PAGE_SIZE, DETAIL_PAGE_SIZE, MAX_PAGE_SIZE, PRESSURE_WINDOW_TOKENS, PRESSURE_WARNING_PCT, PRESSURE_CRITICAL_PCT, LIMIT_TEXT, LIMIT_TOOL_ARGS, LIMIT_TOOL_RESULT, LIMIT_THINKING, MAX_EVENTS_PER_RECORD };
