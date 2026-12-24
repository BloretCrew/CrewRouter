'use strict';

// 响应侧占位符还原：在把上游响应写给客户端之前，把模型输出里的占位符还原为原值。
//
// - 非流式（普通 JSON / 文本响应）：整段文本还原，原值按 JSON 字符串转义写回。
// - SSE 流式：逐事件解析 JSON 的字符串字段。模型按 token 输出时，占位符
//   （如 {{API_KEY_abcd1234}}）可能被拆在相邻的 delta 事件里，此时暂存相关事件，
//   等占位符拼完整再把原值写回第一个事件、清空后续事件，客户端拼接出的文本仍为原值。
// - 签名/加密等不透明字段（signature、encrypted_content、thoughtSignature）保留不动。
// - 二进制或已压缩响应（audio/、image/、Content-Encoding 等）原样透传。
// - 还原后的文本长度与上游不同，写出前移除 Content-Length。

const { StringDecoder } = require('node:string_decoder');
const { restoreText, PLACEHOLDER_FULL_RE, lookupPlaceholder } = require('./placeholders');

const PARTIAL_RE = /^\{\{(?:[A-Z][A-Z0-9_]*(?:[a-z2-7]{0,8}\}?)?)?$/;
const FULL_AT_START_RE = /^\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/;
const OPAQUE_KEYS = new Set(['signature', 'encrypted_content', 'thoughtSignature']);

function isBinaryResponse(res) {
  const encoding = String(res.getHeader('content-encoding') || '').toLowerCase();
  if (encoding && encoding !== 'identity') return true;
  const ct = String(res.getHeader('content-type') || '').toLowerCase();
  return /^(?:audio\/|image\/|video\/|application\/octet-stream|application\/pdf|application\/zip)/.test(ct);
}

// partialPrefixLen 返回字符串末尾疑似“半个占位符”的长度（0 表示没有）。
function partialPrefixLen(str) {
  if (typeof str !== 'string' || !str.includes('{')) return 0;
  const idx = str.lastIndexOf('{{');
  if (idx < 0) return str.endsWith('{') ? 1 : 0;
  const tail = str.slice(idx);
  if (PLACEHOLDER_FULL_RE.test(tail)) return 0;
  if (tail.length <= 48 && PARTIAL_RE.test(tail)) return tail.length;
  return 0;
}

// ---------- JSON 字段路径 ----------
function parsePath(path) {
  const tokens = [];
  const re = /([^.[\]]+)|\[(\d+)\]/g;
  let m;
  while ((m = re.exec(path))) tokens.push(m[2] !== undefined ? Number(m[2]) : m[1]);
  return tokens;
}

function getByPath(obj, path) {
  let cur = obj;
  for (const t of parsePath(path)) {
    if (cur == null) return undefined;
    cur = cur[t];
  }
  return cur;
}

function setByPath(obj, path, value) {
  const tokens = parsePath(path);
  if (!tokens.length) return;
  let cur = obj;
  for (let i = 0; i < tokens.length - 1; i++) {
    cur = cur[tokens[i]];
    if (cur == null) return;
  }
  cur[tokens[tokens.length - 1]] = value;
}

// collectTextPaths 收集事件对象里的字符串字段路径（跳过不透明字段）。
function collectTextPaths(node, out = [], path = '', key = '') {
  if (typeof node === 'string') {
    if (!OPAQUE_KEYS.has(key)) out.push({ path, value: node });
    return out;
  }
  if (Array.isArray(node)) {
    node.forEach((item, i) => collectTextPaths(item, out, `${path}[${i}]`, key));
    return out;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      collectTextPaths(v, out, path ? `${path}.${k}` : k, k);
    }
  }
  return out;
}

// formatEvent 把一个 SSE 事件对象格式化为文本块（含 event: 等前置行）。
function formatEvent(prefixLines, obj) {
  const lines = [...prefixLines, 'data: ' + JSON.stringify(obj)];
  return lines.join('\n');
}

// ---------- SSE 事件还原（含跨事件暂存） ----------
function createSseRestorer(stats) {
  // pending: { path, parts: [{ prefixLines, obj }], rawFirst, rawLast, accumulated }
  let pending = null;

  function restoreValue(value) {
    return restoreText(value, stats, { escapeJson: true });
  }

  function restoredPlaceholder(placeholder) {
    const entry = lookupPlaceholder(placeholder);
    if (entry) {
      if (stats && stats.put) stats.put[placeholder] = (stats.put[placeholder] || 0) + 1;
      return JSON.stringify(entry.value).slice(1, -1);
    }
    if (stats) stats.unresolved = (stats.unresolved || 0) + 1;
    return placeholder;
  }

  // flushPending：放弃暂存，把各事件按普通还原后输出。
  function flushPending(out) {
    if (!pending) return;
    const { path, parts } = pending;
    pending = null;
    for (const part of parts) {
      const cur = getByPath(part.obj, path);
      if (typeof cur === 'string') {
        const restored = restoreValue(cur);
        if (restored !== cur) setByPath(part.obj, path, restored);
      }
      out.push(formatEvent(part.prefixLines, part.obj));
    }
  }

  // resolvePending：占位符已完整，原值写入首个事件，后续事件清空；返回当前事件字段剩余文本。
  function resolvePending(placeholder, remaining, out) {
    const { path, parts } = pending;
    pending = null;
    const first = parts[0];
    const firstRaw = String(getByPath(first.obj, path));
    const tailLen = partialPrefixLen(firstRaw);
    const before = tailLen > 0 ? firstRaw.slice(0, firstRaw.length - tailLen) : firstRaw;
    setByPath(first.obj, path, restoreValue(before) + restoredPlaceholder(placeholder));
    for (let i = 1; i < parts.length; i++) {
      setByPath(parts[i].obj, path, '');
    }
    for (const part of parts) out.push(formatEvent(part.prefixLines, part.obj));
    return remaining;
  }

  // handleJsonEvent 处理一个 SSE 事件 JSON，返回要写出的块文本（不含结尾空行）；
  // 事件被暂存时返回空字符串。
  function handleJsonEvent(prefixLines, obj) {
    const out = [];
    const fields = collectTextPaths(obj);
    if (pending && !fields.some((f) => f.path === pending.path)) {
      flushPending(out);
    }
    let held = false;
    for (const field of fields) {
      const path = field.path;
      let value = field.value;
      let startsPending = false;
      if (pending && pending.path === path) {
        const combined = pending.accumulated + value;
        const full = FULL_AT_START_RE.exec(combined);
        if (full) {
          const remaining = resolvePending(full[0], combined.slice(full[0].length), out);
          value = remaining;
        } else if (PARTIAL_RE.test(combined)) {
          pending.parts.push({ prefixLines: pending.parts.length === 0 ? prefixLines : [], obj });
          pending.accumulated = combined;
          held = true;
          continue;
        } else {
          flushPending(out);
        }
      }
      const restored = restoreValue(value);
      setByPath(obj, path, restored);
      const tailLen = partialPrefixLen(restored);
      if (tailLen > 0) {
        pending = {
          path,
          parts: [{ prefixLines, obj }],
          accumulated: restored.slice(restored.length - tailLen),
        };
        held = true;
        break;
      }
    }
    if (held) return '';
    out.push(formatEvent(prefixLines, obj));
    return out.join('\n\n');
  }

  function flush() {
    const out = [];
    flushPending(out);
    return out.length ? out.join('\n\n') + '\n\n' : '';
  }

  return { handleJsonEvent, flush, get hasPending() { return !!pending; } };
}

// splitSseBlocks 把缓冲文本切成完整事件块（以空行结尾），返回 { list, rest }。
// 用下标扫描而不是反复 slice 剩余缓冲，避免大流下 O(n²) 复制。
function splitSseBlocks(buf) {
  const list = [];
  let start = 0;
  let cursor = 0;
  while (cursor < buf.length) {
    const nl = buf.indexOf('\n', cursor);
    if (nl < 0) break;
    let sepEnd = 0;
    const firstCr = nl > start && buf[nl - 1] === '\r';
    if (buf[nl + 1] === '\n') sepEnd = nl + 2;
    else if (buf[nl + 1] === '\r' && buf[nl + 2] === '\n') sepEnd = nl + 3;
    if (sepEnd > 0) {
      list.push(buf.slice(start, firstCr ? nl - 1 : nl));
      start = sepEnd;
      cursor = sepEnd;
      continue;
    }
    // 单独一个换行可能是事件内多行 data:，也可能是跨块的 \r\n 分片
    cursor = nl + 1;
  }
  return { list, rest: buf.slice(start) };
}

// processSseBlock 返回还原后的完整事件块文本（含结尾空行），空字符串表示事件被暂存。
function processSseBlock(block, restorer, stats) {
  if (!block.trim()) return '';
  const lines = block.split(/\r?\n/);
  const dataIdx = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('data:')) dataIdx.push(i);
  }
  if (dataIdx.length === 0) {
    return block + '\n\n';
  }
  const firstIdx = dataIdx[0];
  const lastIdx = dataIdx[dataIdx.length - 1];
  const prefixLines = lines.slice(0, firstIdx);
  const suffixLines = lines.slice(lastIdx + 1).filter(Boolean);
  const payload = dataIdx.map((i) => lines[i].slice(5).replace(/^ /, '')).join('\n');
  const trimmed = payload.trimStart();
  if (!trimmed || trimmed === '[DONE]' || !(trimmed.startsWith('{') || trimmed.startsWith('['))) {
    return restoreText(block, stats, { escapeJson: true }) + '\n\n';
  }
  let obj;
  try { obj = JSON.parse(payload); } catch {
    return restoreText(block, stats, { escapeJson: true }) + '\n\n';
  }
  if (obj === null || typeof obj !== 'object') {
    return restoreText(block, stats, { escapeJson: true }) + '\n\n';
  }
  const body = restorer.handleJsonEvent(prefixLines, obj);
  if (!body) return '';
  let text = body;
  if (suffixLines.length) {
    // 事件里 data 之后还有字段行（如 id:），保留在末尾
    text += '\n' + suffixLines.join('\n');
  }
  return text + '\n\n';
}

// installResponseRestore 包装 res.write / res.end；stats 为 { put: {}, unresolved: 0 }。
function installResponseRestore(res, stats) {
  if (res._maskingRestoreInstalled) return false;
  res._maskingRestoreInstalled = true;
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const decoder = new StringDecoder('utf8');
  let mode = 0; // 0 未判定, 1 文本还原, 2 原样透传
  let escapeJson = true;
  let isSse = false;
  let pendingText = '';
  let ended = false;
  const restorer = createSseRestorer(stats);

  function decide() {
    if (mode !== 0) return mode;
    if (isBinaryResponse(res)) {
      mode = 2;
      return mode;
    }
    mode = 1;
    const ct = String(res.getHeader('content-type') || '').toLowerCase();
    isSse = /text\/event-stream/.test(ct);
    escapeJson = ct === '' || /json|event-stream/.test(ct);
    if (!res.headersSent) {
      try { res.removeHeader('content-length'); } catch { /* ignore */ }
    }
    return mode;
  }

  function writeText(text, final) {
    if (isSse) {
      let buf = pendingText + text;
      pendingText = '';
      let out = '';
      const blocks = splitSseBlocks(buf);
      pendingText = blocks.rest;
      for (const block of blocks.list) out += processSseBlock(block, restorer, stats);
      if (final) {
        if (pendingText.trim()) {
          out += processSseBlock(pendingText, restorer, stats);
          pendingText = '';
        }
        out += restorer.flush();
      }
      return out;
    }
    let buf = pendingText + text;
    pendingText = '';
    if (!final) {
      const hold = partialPrefixLen(buf);
      if (hold > 0) {
        pendingText = buf.slice(buf.length - hold);
        buf = buf.slice(0, buf.length - hold);
      }
    }
    if (!buf) return '';
    return restoreText(buf, stats, { escapeJson });
  }

  res.write = function write(chunk, encoding, cb) {
    if (ended) return origWrite(chunk, encoding, cb);
    if (decide() === 2) return origWrite(chunk, encoding, cb);
    let text;
    if (typeof chunk === 'string') text = chunk;
    else if (Buffer.isBuffer(chunk)) text = decoder.write(chunk);
    else if (chunk != null) text = String(chunk);
    else text = '';
    const out = writeText(text, false);
    if (!out) {
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    }
    if (typeof encoding === 'function') return origWrite(out, encoding);
    return origWrite(out, typeof encoding === 'string' ? encoding : 'utf8', cb);
  };

  res.end = function end(chunk, encoding, cb) {
    if (ended) return origEnd(chunk, encoding, cb);
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
      encoding = undefined;
    }
    if (decide() === 2) {
      ended = true;
      return origEnd(chunk, encoding, cb);
    }
    let text = '';
    if (chunk !== undefined && chunk !== null) {
      if (typeof chunk === 'string') text = chunk;
      else if (Buffer.isBuffer(chunk)) text = decoder.write(chunk);
      else text = String(chunk);
    }
    const rest = decoder.end();
    if (rest) text += rest;
    const out = writeText(text, true);
    ended = true;
    return origEnd(out, 'utf8', cb);
  };

  return true;
}

module.exports = { installResponseRestore, partialPrefixLen, isBinaryResponse, splitSseBlocks };
