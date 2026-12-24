'use strict';

// 隐私脱敏占位符与内存值表。
//
// 占位符形如 {{API_KEY_k3v9x2mq}}：类型名 + 8 位由 HMAC-SHA256(key, kind \0 value)
// 得出的 base32 片段。同一个值永远得到同一个占位符，多轮对话、prompt cache 和
// thinking 签名回放才能保持一致。原值只保存在本进程内存里，永不落盘；占位符的
// HMAC key 落盘（data/masking.key）只是为了重启后同一值仍对应同一占位符。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_VALUES = 200000;
const MIN_KNOWN_LEN = 8;
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const PLACEHOLDER_RE = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/g;
const PLACEHOLDER_FULL_RE = /^\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}$/;
const PLACEHOLDER_PARTIAL_RE = /^\{\{(?:[A-Z][A-Z0-9_]*(?:[a-z2-7]{0,8}\}?)?)?$/;

let keyBuf = null;
let keyFilePath = null;
let keyOverridden = false;

function defaultKeyPath() {
  return path.join(__dirname, '..', '..', '..', 'data', 'masking.key');
}

// SetKeyPath 只在 key 尚未加载时生效，测试或部署时可以指定文件位置。
function setKeyPath(filePath) {
  if (keyBuf) return;
  keyFilePath = filePath;
  keyOverridden = true;
}

// resetForTest 清空内存状态并允许重新指定 key 路径（仅测试使用）。
function resetForTest() {
  keyBuf = null;
  keyFilePath = null;
  keyOverridden = false;
  values.clear();
  knownByPrefix.clear();
  knownPrefixByPlaceholder.clear();
  knownFirstCharCounts.clear();
  knownAddOrder.length = 0;
  knownHead = 0;
}

function loadKey() {
  const file = keyOverridden ? keyFilePath : (keyFilePath || defaultKeyPath());
  if (file) {
    try {
      const buf = fs.readFileSync(file);
      if (buf.length >= 32) return buf.subarray(0, 32);
    } catch { /* 首次生成 */ }
  }
  const fresh = crypto.randomBytes(32);
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, fresh, { mode: 0o600 });
    } catch { /* 只读环境下退回纯内存 key */ }
  }
  return fresh;
}

function getKey() {
  if (!keyBuf) keyBuf = loadKey();
  return keyBuf;
}

function base32(bytes, chars) {
  let out = '';
  let bits = 0;
  let acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < chars) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= chars) break;
  }
  return out;
}

function tag(kind, value) {
  const h = crypto.createHmac('sha256', getKey()).update(kind + '\0' + value).digest();
  return '{{' + kind + '_' + base32(h, 8) + '}}';
}

// values 按最近访问顺序保存（Map 插入顺序）：touch 把条目移到末尾，
// makeRoom 直接淘汰前一半，避免满表时排序 20 万条。
const values = new Map(); // placeholder -> { value, kind }

function touch(p) {
  const entry = values.get(p);
  if (!entry) return;
  values.delete(p);
  values.set(p, entry);
}

function makeRoom() {
  if (values.size < MAX_VALUES) return;
  let drop = Math.ceil(values.size / 2);
  for (const p of values.keys()) {
    if (drop-- <= 0) break;
    values.delete(p);
    forgetKnown(p);
  }
}

// 已脱敏过的值：按前 8 个字符索引，后续请求里脱离规则上下文出现也认得出来。
const knownByPrefix = new Map(); // prefix(8) -> Map(placeholder -> value)
const knownPrefixByPlaceholder = new Map(); // placeholder -> prefix(8)
const knownFirstCharCounts = new Map(); // 首字符 code -> 以该字符开头的 prefix 数
const knownAddOrder = [];
let knownHead = 0;
const MAX_KNOWN = MAX_VALUES;

function removeKnownFromBucket(prefix, placeholder) {
  knownPrefixByPlaceholder.delete(placeholder);
  const bucket = knownByPrefix.get(prefix);
  if (!bucket) return;
  bucket.delete(placeholder);
  if (bucket.size === 0) {
    knownByPrefix.delete(prefix);
    const code = prefix.charCodeAt(0);
    const count = knownFirstCharCounts.get(code) || 0;
    if (count <= 1) knownFirstCharCounts.delete(code);
    else knownFirstCharCounts.set(code, count - 1);
  }
}

function addKnown(placeholder, value) {
  if (value.length < MIN_KNOWN_LEN) return;
  const prefix = value.slice(0, MIN_KNOWN_LEN);
  let bucket = knownByPrefix.get(prefix);
  if (!bucket) {
    bucket = new Map();
    knownByPrefix.set(prefix, bucket);
    const code = prefix.charCodeAt(0);
    knownFirstCharCounts.set(code, (knownFirstCharCounts.get(code) || 0) + 1);
  }
  if (bucket.has(placeholder)) return;
  bucket.set(placeholder, value);
  knownPrefixByPlaceholder.set(placeholder, prefix);
  knownAddOrder.push({ prefix, placeholder });
  while (knownAddOrder.length - knownHead > MAX_KNOWN) {
    const old = knownAddOrder[knownHead++];
    const b = knownByPrefix.get(old.prefix);
    if (!b || !b.has(old.placeholder)) continue;
    removeKnownFromBucket(old.prefix, old.placeholder);
  }
  if (knownHead > 8192 && knownHead * 2 > knownAddOrder.length) {
    knownAddOrder.splice(0, knownHead);
    knownHead = 0;
  }
}

function forgetKnown(placeholder) {
  const prefix = knownPrefixByPlaceholder.get(placeholder);
  if (prefix !== undefined) removeKnownFromBucket(prefix, placeholder);
}

// remember 记住一个值并返回占位符。preview 场景用 tag 直接计算，不写内存。
function placeholderFor(kind, value, remember = true) {
  const p = tag(kind, value);
  if (!remember) return p;
  if (!values.has(p)) {
    makeRoom();
    values.set(p, { value: String(value), kind });
    addKnown(p, String(value));
    return p;
  }
  touch(p);
  return p;
}

function lookupPlaceholder(p) {
  return values.get(p) || null;
}

// knownSpans 在 text 中查找已经脱敏过的值，返回 span 列表（同值同占位符）。
function knownSpans(text) {
  if (knownByPrefix.size === 0 || text.length < MIN_KNOWN_LEN) return [];
  const out = [];
  for (let i = 0; i <= text.length - MIN_KNOWN_LEN; i++) {
    if (!knownFirstCharCounts.has(text.charCodeAt(i))) continue;
    const prefix = text.slice(i, i + MIN_KNOWN_LEN);
    const bucket = knownByPrefix.get(prefix);
    if (!bucket) continue;
    let best = null;
    for (const [placeholder, value] of bucket) {
      if (value.length < MIN_KNOWN_LEN || !text.startsWith(value, i)) continue;
      if (!best || value.length > best.value.length) best = { placeholder, value };
    }
    if (!best) continue;
    const kind = kindOfPlaceholder(best.placeholder);
    out.push({
      start: i,
      end: i + best.value.length,
      kind,
      value: best.value,
      placeholder: best.placeholder,
      known: true,
      order: 10000,
    });
    i += best.value.length - 1;
  }
  return out;
}

function kindOfPlaceholder(p) {
  const m = /^\{\{([A-Z][A-Z0-9_]*)_[a-z2-7]{8}\}\}$/.exec(p);
  return m ? m[1] : 'SECRET';
}

// restoreText 把 text 中的占位符还原为原值，同时统计还原与未解析次数。
// escapeJson 为 true 时按 JSON 字符串内容转义原值（网关响应均为 JSON/SSE）。
function restoreText(text, stats, options = {}) {
  if (typeof text !== 'string' || !text.includes('{{')) return text;
  const escapeJson = options.escapeJson === true;
  return text.replace(PLACEHOLDER_RE, (m) => {
    const entry = values.get(m);
    if (entry) {
      if (stats && stats.put) stats.put[m] = (stats.put[m] || 0) + 1;
      if (!escapeJson) return entry.value;
      return JSON.stringify(entry.value).slice(1, -1);
    }
    if (stats) stats.unresolved = (stats.unresolved || 0) + 1;
    return m;
  });
}

// hint 只保留类型、首字符和长度，供记录与展示，绝不原样记录值。
function hint(kind, value, personal) {
  const n = [...value].length;
  if (n < 2) return { head: '', len: n };
  let k = 1;
  if (!personal && kind !== 'TERM' && n >= 16) {
    k = 0;
    for (const c of value) {
      if (k >= 4 || !/[A-Za-z_-]/.test(c)) break;
      k += 1;
      if (c === '-' || c === '_') break;
    }
    k = Math.max(k, 1);
  }
  return { head: [...value].slice(0, k).join(''), len: n };
}

function containsPlaceholder(text) {
  if (typeof text !== 'string' || !text.includes('{{')) return false;
  PLACEHOLDER_RE.lastIndex = 0;
  return PLACEHOLDER_RE.test(text);
}

module.exports = {
  PLACEHOLDER_RE,
  PLACEHOLDER_FULL_RE,
  PLACEHOLDER_PARTIAL_RE,
  MIN_KNOWN_LEN,
  setKeyPath,
  resetForTest,
  tag,
  placeholderFor,
  lookupPlaceholder,
  knownSpans,
  kindOfPlaceholder,
  restoreText,
  hint,
  containsPlaceholder,
  kindOf: kindOfPlaceholder,
  _values: values,
};
