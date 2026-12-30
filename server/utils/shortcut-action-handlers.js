'use strict';

// 快捷指令扩展动作处理器：数据/文本、AI、集成、网关守卫与持久状态。
// 流程控制类动作（if/switch/loop/parallel/retry/try_catch/call_shortcut/return/wait_until）由 runner 处理。

const crypto = require('crypto');
const { interpolate, valueToText, toText, getPath } = require('./shortcut-expression');
const { callInternalLLM, resolveDefaultModel } = require('./internal-llm');
const { extractDocumentText } = require('./document-extract');
const { validateUrl } = require('./url-validator');
const { pinnedFetchValidated } = require('../proxy-pool');
const { decryptSecret } = require('./secret-crypto');

const rateBuckets = new Map();
const cacheStore = new Map();

function resetRuntimeState() {
  rateBuckets.clear();
  cacheStore.clear();
}

function textOf(value) {
  return toText(value);
}

function parseJsonMaybe(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return value;
  try { return JSON.parse(text); } catch (_) { return value; }
}

function extractJsonBlock(text) {
  const raw = String(text || '').trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(body.slice(start, end + 1)); } catch (_) { /* ignore */ }
  }
  const arrStart = body.indexOf('[');
  const arrEnd = body.lastIndexOf(']');
  if (arrStart >= 0 && arrEnd > arrStart) {
    try { return JSON.parse(body.slice(arrStart, arrEnd + 1)); } catch (_) { /* ignore */ }
  }
  return null;
}

function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function llmBudget(ctx, env) {
  const limit = Number(ctx.limits?.max_llm_calls) || 20;
  if (ctx.budget.llmCalls >= limit) throw new Error(`模型调用次数超过上限 ${limit}`);
  ctx.budget.llmCalls += 1;
}

async function callLLM(ctx, env, params) {
  llmBudget(ctx, env);
  const modelId = params.modelId || '';
  if (env.dryRun) {
    return { content: `[preview] ${String(params.prompt || '').slice(0, 120)}`, model: modelId || 'preview', usage: null, dryRun: true };
  }
  const fn = env.deps?.callInternalLLM || callInternalLLM;
  const result = await fn({
    db: ctx.db,
    userId: ctx.userId,
    apiKeyId: env.apiKeyId || null,
    modelId,
    prompt: valueToText(params.prompt),
    system: valueToText(params.system || ''),
    maxTokens: params.maxTokens || 1024,
    temperature: params.temperature ?? null,
    purpose: params.purpose || 'shortcut',
    timeoutMs: Math.min(60000, Math.max(3000, ctx.deadline - Date.now())),
    signal: env.signal || null,
  });
  return result || {};
}

async function resolveModelId(ctx, env, modelId) {
  if (modelId) return modelId;
  if (env.deps?.resolveDefaultModel) return env.deps.resolveDefaultModel(ctx.userId);
  return resolveDefaultModel(ctx.db, ctx.userId);
}

async function fetchUrl(ctx, env, url, { method = 'GET', headers = {}, body, maxBytes = 65536, timeoutMs = 15000 } = {}) {
  if (env.dryRun) return { status: 0, ok: false, preview: true, text: '[preview]', json: null, headers: {} };
  if (env.deps?.fetch) {
    const res = await env.deps.fetch(url, { method, headers, body });
    const raw = res.text !== undefined ? String(res.text) : (res.body !== undefined ? valueToText(res.body) : '');
    const text = raw.slice(0, maxBytes);
    let json = res.json !== undefined ? res.json : null;
    if (json == null) { try { json = JSON.parse(text); } catch (_) { json = null; } }
    return { status: Number(res.status) || 200, ok: res.ok !== false, headers: res.headers || {}, text, json, body: json != null ? json : text };
  }
  const check = await validateUrl(url, { allowPrivate: false });
  if (!check.ok) throw new Error(check.error || 'URL 未通过安全校验');
  const response = await pinnedFetchValidated(check, {
    method,
    headers: { 'User-Agent': 'CrewRouter-Shortcut/1.0', ...headers },
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(Math.min(20000, Math.max(1000, timeoutMs))),
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('不自动跟随重定向');
  }
  const reader = response.body?.getReader?.();
  const chunks = [];
  let total = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value));
    }
  }
  const text = Buffer.concat(chunks).toString('utf8').slice(0, maxBytes);
  const contentType = String(response.headers?.get?.('content-type') || '');
  let json = null;
  if (contentType.includes('json') || /^\s*[[{]/.test(text)) {
    try { json = JSON.parse(text); } catch (_) { json = null; }
  }
  return {
    status: response.status,
    ok: response.ok === true,
    headers: Object.fromEntries((response.headers?.entries?.() || [])),
    text,
    json,
    body: json != null ? json : text,
  };
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssXml(xml, limit = 10) {
  const text = String(xml || '');
  const items = [];
  const blocks = text.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  for (const block of blocks.slice(0, limit)) {
    const pick = (tag) => {
      const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
      if (!m) return '';
      return stripHtml(m[1]).replace(/^<!\[CDATA\[|\]\]>$/g, '').trim();
    };
    const linkMatch = /<link[^>]*href="([^"]+)"/i.exec(block) || /<link[^>]*>([\s\S]*?)<\/link>/i.exec(block);
    const guid = pick('guid') || pick('id') || (linkMatch ? linkMatch[1] : '') || `${pick('title')}:${pick('pubDate') || pick('published')}`;
    items.push({
      title: pick('title'),
      link: linkMatch ? linkMatch[1].trim() : '',
      guid,
      published: pick('pubDate') || pick('published') || pick('updated'),
      summary: pick('description') || pick('summary') || pick('content'),
    });
  }
  return items;
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function safeMathExpression(expr) {
  const src = String(expr || '').replace(/\s+/g, '');
  if (!/^[0-9+\-*/().%]+$/.test(src)) throw new Error('表达式只支持数字与 + - * / % ( )');
  let pos = 0;
  const peek = () => src[pos];
  const parseNumber = () => {
    const start = pos;
    while (pos < src.length && /[0-9.]/.test(src[pos])) pos += 1;
    if (start === pos) throw new Error('表达式格式无效');
    return Number(src.slice(start, pos));
  };
  const parsePrimary = () => {
    if (peek() === '(') {
      pos += 1;
      const val = parseExpr();
      if (peek() !== ')') throw new Error('括号不匹配');
      pos += 1;
      return val;
    }
    if (peek() === '-') { pos += 1; return -parsePrimary(); }
    if (peek() === '+') { pos += 1; return parsePrimary(); }
    return parseNumber();
  };
  const parseTerm = () => {
    let val = parsePrimary();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = peek();
      pos += 1;
      const rhs = parsePrimary();
      if (op === '*') val *= rhs;
      else if (op === '/') val /= rhs;
      else val %= rhs;
    }
    return val;
  };
  const parseExpr = () => {
    let val = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = peek();
      pos += 1;
      const rhs = parseTerm();
      val = op === '+' ? val + rhs : val - rhs;
    }
    return val;
  };
  const value = parseExpr();
  if (pos !== src.length || !Number.isFinite(value)) throw new Error('表达式格式无效');
  return value;
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const parsed = parseJsonMaybe(value);
    if (Array.isArray(parsed)) return parsed;
    if (value.trim() === '') return [];
    return value.split(',').map(s => s.trim()).filter(Boolean);
  }
  if (value && typeof value === 'object') return Object.values(value);
  if (value === undefined || value === null) return [];
  return [value];
}

async function readSecretValue(ctx, env, name) {
  if (ctx.secrets && Object.prototype.hasOwnProperty.call(ctx.secrets, name)) return String(ctx.secrets[name] ?? '');
  if (env.deps?.loadSecret) {
    const value = await env.deps.loadSecret(name, ctx.shortcut?.id, ctx.userId);
    if (value !== undefined && value !== null) return String(value);
  }
  try {
    const r = await ctx.db.query(
      'SELECT value_encrypted FROM shortcut_secrets WHERE shortcut_id = $1 AND user_id = $2 AND name = $3 LIMIT 1',
      [env.shortcut.id, ctx.userId, name]
    );
    const row = r.rows?.[0];
    if (row) return String(decryptSecret(row.value_encrypted) || '');
  } catch (_) { /* 表可能尚未建立 */ }
  return undefined;
}

async function storageSet(ctx, env, key, value, ttlMs) {
  if (env.dryRun) return { key, dryRun: true, preview: true };
  await ctx.db.query(
    `INSERT INTO shortcut_state (shortcut_id, key, value, expires_at, updated_at)
     VALUES ($1, $2, $3::jsonb, CASE WHEN $4::bigint > 0 THEN NOW() + ($4::bigint * INTERVAL '1 millisecond') ELSE NULL END, NOW())
     ON CONFLICT (shortcut_id, key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at, updated_at = NOW()`,
    [env.shortcut.id, key, JSON.stringify(value ?? null), Math.max(0, Math.floor(Number(ttlMs) || 0))]
  );
  return { key, value };
}

async function storageGet(ctx, env, key) {
  try {
    const r = await ctx.db.query(
      'SELECT value, expires_at FROM shortcut_state WHERE shortcut_id = $1 AND key = $2 LIMIT 1',
      [env.shortcut.id, key]
    );
    const row = r.rows?.[0];
    if (!row) return { found: false, value: undefined };
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return { found: false, value: undefined, expired: true };
    return { found: true, value: row.value };
  } catch (_) {
    return { found: false, value: undefined };
  }
}

async function handleAction(ctx, action, env) {
  const cfg = action.config || {};
  switch (action.type) {
    case 'json_extract': {
      const sourceRaw = interpolate(ctx, cfg.source);
      const source = typeof sourceRaw === 'string' ? parseJsonMaybe(sourceRaw) : sourceRaw;
      const path = textOf(interpolate(ctx, cfg.path || ''));
      let value = path ? getPath(source, path) : source;
      if (value === undefined) value = interpolate(ctx, cfg.default);
      if (cfg.expand === true && Array.isArray(value)) {
        return { value, items: value, count: value.length, text: valueToText(value) };
      }
      return { value, text: valueToText(value) };
    }
    case 'text_transform': {
      const input = interpolate(ctx, cfg.text);
      let text = valueToText(input);
      const op = cfg.operation || 'trim';
      if (op === 'trim') text = text.trim();
      else if (op === 'upper') text = text.toUpperCase();
      else if (op === 'lower') text = text.toLowerCase();
      else if (op === 'replace') text = text.split(valueToText(interpolate(ctx, cfg.find))).join(valueToText(interpolate(ctx, cfg.replace)));
      else if (op === 'regex_replace') {
        const pattern = valueToText(interpolate(ctx, cfg.pattern));
        const flags = String(cfg.flags || 'g');
        let re;
        try { re = new RegExp(pattern, flags); } catch (_) { throw new Error('正则表达式无效'); }
        text = text.replace(re, valueToText(interpolate(ctx, cfg.replace)));
      } else if (op === 'split') {
        const sep = valueToText(interpolate(ctx, cfg.separator)) || ',';
        const arr = text.split(sep);
        return { value: arr, items: arr, count: arr.length, text: valueToText(arr) };
      } else if (op === 'join') {
        text = toArray(input).map(v => (typeof v === 'object' ? valueToText(v) : String(v))).join(valueToText(interpolate(ctx, cfg.separator)) || ',');
      } else if (op === 'truncate') {
        const limit = Math.max(0, Number(cfg.limit) || 0);
        if (limit > 0 && text.length > limit) text = `${text.slice(0, Math.max(0, limit - 1))}…`;
      } else if (op === 'strip_html') text = stripHtml(text);
      else if (op === 'slugify') text = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
      return { text };
    }
    case 'date_time': {
      const op = cfg.operation || 'now';
      const parse = (v) => {
        const raw = interpolate(ctx, v);
        const d = raw instanceof Date ? raw : new Date(raw === undefined || raw === '' ? Date.now() : raw);
        if (Number.isNaN(d.getTime())) throw new Error('无法解析时间');
        return d;
      };
      let date = new Date();
      if (op === 'now') date = new Date();
      else if (op === 'format' || op === 'parse') date = parse(cfg.value);
      else if (op === 'add') {
        date = parse(cfg.value);
        const amount = Number(cfg.amount) || 0;
        const unitMs = { seconds: 1000, minutes: 60000, hours: 3600000, days: 86400000, weeks: 604800000 }[cfg.unit] || 86400000;
        date = new Date(date.getTime() + amount * unitMs);
      } else if (op === 'diff') {
        const start = parse(cfg.value);
        const target = cfg.target ? parse(cfg.target) : new Date();
        const diffMs = target.getTime() - start.getTime();
        return { value: diffMs, milliseconds: diffMs, seconds: diffMs / 1000, text: String(diffMs) };
      }
      const format = cfg.format ? textOf(interpolate(ctx, cfg.format)) : '';
      const formatted = format ? formatDate(date, format, cfg.timezone) : date.toISOString();
      return { iso: date.toISOString(), timestamp: date.getTime(), formatted, text: formatted };
    }
    case 'array_ops': {
      const arr = toArray(interpolate(ctx, cfg.input));
      const op = cfg.operation || 'length';
      const field = cfg.field || '';
      const values = field ? arr.map(v => getPath(v, field)) : arr;
      if (op === 'length') return { value: arr.length, count: arr.length, text: String(arr.length) };
      if (op === 'join') { const text = values.map(v => valueToText(v)).join(textOf(interpolate(ctx, cfg.separator)) || ','); return { value: text, text }; }
      if (op === 'first') { const value = values[0]; return { value, text: valueToText(value) }; }
      if (op === 'last') { const value = values[values.length - 1]; return { value, text: valueToText(value) }; }
      if (op === 'sort') { const value = values.slice().sort((a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b)))); return { value, items: value, text: valueToText(value) }; }
      if (op === 'unique') { const seen = new Set(); const value = values.filter(v => { const k = typeof v === 'object' ? JSON.stringify(v) : String(v); if (seen.has(k)) return false; seen.add(k); return true; }); return { value, items: value, text: valueToText(value) }; }
      if (op === 'reverse') { const value = values.slice().reverse(); return { value, items: value, text: valueToText(value) }; }
      if (op === 'limit') { const value = values.slice(0, Math.max(0, Number(cfg.limit) || 0)); return { value, items: value, text: valueToText(value) }; }
      if (op === 'filter') {
        const needle = textOf(interpolate(ctx, cfg.value)).toLowerCase();
        const value = values.filter(v => valueToText(v).toLowerCase().includes(needle));
        return { value, items: value, text: valueToText(value) };
      }
      if (op === 'map') {
        const path = textOf(interpolate(ctx, cfg.value));
        const value = path ? values.map(v => getPath(v, path)) : values;
        return { value, items: value, text: valueToText(value) };
      }
      const nums = values.map(Number).filter(Number.isFinite);
      if (op === 'sum') { const v = nums.reduce((a, b) => a + b, 0); return { value: v, text: String(v) }; }
      if (op === 'avg') { const v = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0; return { value: v, text: String(v) }; }
      if (op === 'min') { const v = nums.length ? Math.min(...nums) : null; return { value: v, text: String(v ?? '') }; }
      if (op === 'max') { const v = nums.length ? Math.max(...nums) : null; return { value: v, text: String(v ?? '') }; }
      return { value: arr, text: valueToText(arr) };
    }
    case 'math': {
      const expression = textOf(interpolate(ctx, cfg.expression));
      const raw = safeMathExpression(expression);
      const precision = Math.max(0, Math.min(10, Number(cfg.precision) || 0));
      const factor = 10 ** precision;
      const value = Math.round(raw * factor) / factor;
      return { value, text: String(value) };
    }
    case 'encode_hash': {
      const valueText = textOf(interpolate(ctx, cfg.value));
      const op = cfg.operation || 'base64_encode';
      let value;
      if (op === 'base64_encode') value = Buffer.from(valueText, 'utf8').toString('base64');
      else if (op === 'base64_decode') value = Buffer.from(valueText, 'base64').toString('utf8');
      else if (op === 'url_encode') value = encodeURIComponent(valueText);
      else if (op === 'url_decode') value = decodeURIComponent(valueText);
      else if (op === 'sha256') value = crypto.createHash('sha256').update(valueText).digest('hex');
      else if (op === 'md5') value = crypto.createHash('md5').update(valueText).digest('hex');
      else if (op === 'uuid') value = crypto.randomUUID();
      return { value, text: String(value) };
    }
    case 'document_extract': {
      const direct = textOf(interpolate(ctx, cfg.text || ''));
      if (direct && cfg.source === '' && cfg.text !== '') return { ok: true, text: direct, kind: 'text' };
      if (env.dryRun) return { ok: true, text: '[preview] 文档文本', dryRun: true };
      const sourceRaw = interpolate(ctx, cfg.source || '{{input.file.base64}}');
      const base64 = textOf(sourceRaw).replace(/^data:[^,]+,/, '');
      if (!base64) throw new Error('缺少文档内容');
      const filename = textOf(interpolate(ctx, cfg.filename || ''));
      const mime = textOf(interpolate(ctx, cfg.mime || ''));
      const result = await extractDocumentText({ bytes: Buffer.from(base64, 'base64'), filename, mime });
      if (!result.ok) throw new Error(result.error || '文档解析失败');
      return result;
    }
    case 'read_url': {
      const url = textOf(interpolate(ctx, cfg.url));
      if (!/^https?:\/\//i.test(url)) throw new Error('URL 必须以 http:// 或 https:// 开头');
      const res = await fetchUrl(ctx, env, url, {
        method: cfg.method || 'GET',
        headers: interpolate(ctx, cfg.headers || {}),
        body: cfg.body ? textOf(interpolate(ctx, cfg.body)) : undefined,
        maxBytes: cfg.max_bytes || 65536,
        timeoutMs: 15000,
      });
      const text = cfg.strip_html !== false && !res.json ? stripHtml(res.text) : res.text;
      return { ...res, text, raw_text: res.text };
    }
    case 'artifact_write': {
      const name = textOf(interpolate(ctx, cfg.name || 'output.txt')) || 'output.txt';
      const mime = textOf(interpolate(ctx, cfg.mime || 'text/plain')) || 'text/plain';
      const contentRaw = interpolate(ctx, cfg.content);
      const contentText = textOf(contentRaw);
      if (env.dryRun) return { file: { name, mime, preview: true }, text: contentText, dryRun: true };
      const base64 = cfg.encoding === 'base64'
        ? contentText
        : Buffer.from(contentText, 'utf8').toString('base64');
      return { file: { name, mime, base64 }, text: contentText };
    }
    case 'classify': {
      const text = textOf(interpolate(ctx, cfg.text));
      const labels = Array.isArray(cfg.labels) ? cfg.labels : [];
      const modelId = await resolveModelId(ctx, env, cfg.model_id);
      const prompt = [
        'Classify the following text into exactly one label from the list.',
        `Labels: ${labels.join(', ')}`,
        'Return only the label text.',
        '',
        text.slice(0, 8000),
      ].join('\n');
      const res = await callLLM(ctx, env, { modelId, prompt, system: cfg.system, maxTokens: 32, purpose: 'shortcut_classify' });
      const raw = String(res.content || '').trim();
      const lower = raw.toLowerCase();
      let label = labels.find(l => lower === String(l).toLowerCase())
        || labels.find(l => lower.includes(String(l).toLowerCase()))
        || raw.split(/\s+/)[0] || '';
      if (env.dryRun) label = labels[0] || '';
      return { label, text: label, raw, model: res.model || modelId };
    }
    case 'extract': {
      const text = textOf(interpolate(ctx, cfg.text));
      const modelId = await resolveModelId(ctx, env, cfg.model_id);
      const prompt = [
        'Extract structured data from the text and return only valid JSON matching this schema:',
        JSON.stringify(cfg.fields || {}, null, 2),
        cfg.prompt ? `Extra instruction: ${textOf(interpolate(ctx, cfg.prompt))}` : '',
        '',
        text.slice(0, 12000),
      ].filter(Boolean).join('\n');
      const res = await callLLM(ctx, env, { modelId, prompt, maxTokens: 1024, purpose: 'shortcut_extract' });
      if (env.dryRun) return { data: {}, text: '[preview]', model: res.model || modelId, dryRun: true };
      const data = extractJsonBlock(res.content) ?? {};
      return { data, text: JSON.stringify(data), raw: res.content || '', model: res.model || modelId };
    }
    case 'summarize': {
      const text = textOf(interpolate(ctx, cfg.text));
      const modelId = await resolveModelId(ctx, env, cfg.model_id);
      const prompt = `Summarize the following text in at most ${cfg.max_length || 500} characters, style: ${cfg.style || 'concise'}.\n\n${text.slice(0, 16000)}`;
      const res = await callLLM(ctx, env, { modelId, prompt, maxTokens: 1024, purpose: 'shortcut_summarize' });
      const summary = String(res.content || '').trim();
      return { text: summary, summary, model: res.model || modelId };
    }
    case 'translate': {
      const text = textOf(interpolate(ctx, cfg.text));
      const modelId = await resolveModelId(ctx, env, cfg.model_id);
      const prompt = [
        `Translate the following text${cfg.source_language ? ` from ${cfg.source_language}` : ''} into ${cfg.target_language}. Return only the translation.`,
        cfg.glossary ? `Glossary:\n${textOf(interpolate(ctx, cfg.glossary))}` : '',
        '',
        text.slice(0, 16000),
      ].filter(Boolean).join('\n');
      const res = await callLLM(ctx, env, { modelId, prompt, maxTokens: 2048, purpose: 'shortcut_translate' });
      const translation = String(res.content || '').trim();
      return { text: translation, translation, model: res.model || modelId };
    }
    case 'embed': {
      const text = textOf(interpolate(ctx, cfg.text));
      if (env.dryRun) return { vector: [], text: '[preview]', dryRun: true };
      let vector;
      if (env.deps?.embed) {
        const res = await env.deps.embed({ userId: ctx.userId, modelId: cfg.model_id || '', text });
        vector = Array.isArray(res) ? res : (res?.vector || []);
      } else {
        const modelId = await resolveModelId(ctx, env, cfg.model_id);
        const res = await callLLM(ctx, env, {
          modelId,
          prompt: `Return a JSON array of numbers representing the embedding for the following text. Only output JSON array.\n\n${text.slice(0, 4000)}`,
          maxTokens: 1024,
          purpose: 'shortcut_embed',
        });
        const parsed = extractJsonBlock(res.content);
        vector = Array.isArray(parsed) ? parsed.map(Number) : [];
      }
      let similarity = null;
      if (cfg.compare_to) {
        const otherText = textOf(interpolate(ctx, cfg.compare_to));
        let other;
        if (env.deps?.embed) {
          const res = await env.deps.embed({ userId: ctx.userId, modelId: cfg.model_id || '', text: otherText });
          other = Array.isArray(res) ? res : (res?.vector || []);
        } else {
          other = vector;
        }
        similarity = cosineSimilarity(vector, other);
      }
      return { vector, similarity, text: valueToText(vector) };
    }
    case 'compare': {
      const models = Array.isArray(cfg.model_ids) ? cfg.model_ids : [];
      const prompt = textOf(interpolate(ctx, cfg.prompt));
      const system = textOf(interpolate(ctx, cfg.system || ''));
      const results = await Promise.all(models.map(async (modelId) => {
        try {
          const res = await callLLM(ctx, env, { modelId, prompt, system, maxTokens: cfg.max_tokens || 512, purpose: 'shortcut_compare' });
          return { model_id: modelId, text: String(res.content || ''), usage: res.usage || null };
        } catch (error) {
          return { model_id: modelId, error: error.message || String(error), text: '' };
        }
      }));
      const ok = results.filter(r => !r.error && r.text);
      let summary = '';
      if (cfg.strategy === 'vote') {
        const counts = new Map();
        for (const r of ok) { const k = r.text.trim().toLowerCase(); counts.set(k, (counts.get(k) || 0) + 1); }
        const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
        summary = ok.find(r => r.text.trim().toLowerCase() === best?.[0])?.text || '';
      } else {
        summary = ok[0]?.text || '';
      }
      return { results, summary, text: summary, dryRun: env.dryRun === true };
    }
    case 'image_generate': {
      const prompt = textOf(interpolate(ctx, cfg.prompt));
      if (env.dryRun) return { images: [], text: '[preview] 图片生成', dryRun: true };
      if (!env.deps?.imageGenerate) throw new Error('当前环境未配置图像生成能力');
      const res = await env.deps.imageGenerate({ userId: ctx.userId, modelId: cfg.model_id || '', prompt, size: cfg.size, count: cfg.count });
      const images = Array.isArray(res?.images) ? res.images : (res?.base64 ? [{ base64: res.base64, mime: res.mime || 'image/png' }] : []);
      const first = images[0] || null;
      const out = { images, text: res?.text || `已生成 ${images.length} 张图片` };
      if (first?.base64) out.file = { name: first.name || 'image.png', mime: first.mime || 'image/png', base64: first.base64 };
      return out;
    }
    case 'speech': {
      if (env.dryRun) return { text: '[preview] 语音', dryRun: true };
      if (!env.deps?.speech) throw new Error('当前环境未配置语音能力');
      const res = await env.deps.speech({
        userId: ctx.userId,
        modelId: cfg.model_id || '',
        operation: cfg.operation || 'tts',
        text: textOf(interpolate(ctx, cfg.text)),
        voice: cfg.voice || '',
        audioBase64: textOf(interpolate(ctx, cfg.audio_base64 || '')),
      });
      const out = { text: res?.text || '', audio_base64: res?.audio_base64 || res?.audioBase64 || '' };
      if (out.audio_base64) out.file = { name: res?.name || 'speech.mp3', mime: res?.mime || 'audio/mpeg', base64: out.audio_base64 };
      return out;
    }
    case 'email': {
      const to = textOf(interpolate(ctx, cfg.to));
      const subject = textOf(interpolate(ctx, cfg.subject));
      const body = textOf(interpolate(ctx, cfg.body));
      const html = textOf(interpolate(ctx, cfg.html || ''));
      if (env.dryRun) return { sent: true, dryRun: true, to, subject, text: `[preview] 邮件发送至 ${to}` };
      let result;
      if (env.deps?.sendEmail) result = await env.deps.sendEmail({ to, subject, text: body, html });
      else {
        const { sendSimpleEmail } = require('./email');
        result = await sendSimpleEmail(to, subject, body, html || undefined);
      }
      if (result && result.success === false) throw new Error(result.error || '邮件发送失败');
      return { sent: true, to, subject, message_id: result?.messageId || '', text: `邮件已发送至 ${to}` };
    }
    case 'rss': {
      const url = textOf(interpolate(ctx, cfg.url));
      if (!/^https?:\/\//i.test(url)) throw new Error('Feed 地址必须以 http:// 或 https:// 开头');
      const res = await fetchUrl(ctx, env, url, { maxBytes: 512 * 1024, timeoutMs: 15000 });
      const items = parseRssXml(res.text, cfg.limit || 10);
      return { items, count: items.length, text: items.map(i => i.title).filter(Boolean).join('\n') };
    }
    case 'mcp_tool': {
      const tool = textOf(interpolate(ctx, cfg.tool));
      const args = interpolate(ctx, cfg.args || {});
      if (env.dryRun) return { tool, args, result: { preview: true }, text: '[preview]' };
      if (!env.deps?.mcpCall) throw new Error('当前环境未配置 MCP 调用能力');
      const result = await env.deps.mcpCall({ userId: ctx.userId, server: cfg.server || '', tool, args });
      return { tool, result, text: valueToText(result) };
    }
    case 'connector': {
      const connectorId = textOf(interpolate(ctx, cfg.connector_id));
      const actionName = textOf(interpolate(ctx, cfg.action));
      const params = interpolate(ctx, cfg.params || {});
      if (env.dryRun) return { connector_id: connectorId, action: actionName, params, result: { preview: true }, text: '[preview]' };
      if (!env.deps?.connectorCall) throw new Error('当前环境未配置 Connector 调用能力');
      const result = await env.deps.connectorCall({ userId: ctx.userId, connectorId, action: actionName, params });
      return { connector_id: connectorId, action: actionName, result, text: valueToText(result) };
    }
    case 'quota_guard': {
      let balance;
      if (typeof env.deps?.getBalance === 'function') balance = await env.deps.getBalance(ctx.userId);
      else if (ctx.input && ctx.input.balance !== undefined) balance = Number(ctx.input.balance);
      else {
        try {
          const r = await ctx.db.query('SELECT balance, refund_balance FROM users WHERE id = $1 LIMIT 1', [ctx.userId]);
          const row = r.rows?.[0];
          if (row) balance = (Number(row.balance) || 0) + (Number(row.refund_balance) || 0);
        } catch (_) { /* 余额读取失败时放行 */ }
      }
      if (balance === undefined || balance === null || !Number.isFinite(Number(balance))) {
        return { ok: true, balance: null, action: cfg.action || 'reject', text: '未取得余额信息，放行', skipped: true };
      }
      const min = Number(cfg.min_balance) || 0;
      const ok = Number(balance) >= min;
      if (!ok) {
        if (cfg.action === 'reject') {
          ctx.directives.reject = { status: 402, message: `余额不足：当前 ${balance}，至少需要 ${min}` };
        } else if (cfg.action === 'downgrade' && cfg.fallback_model) {
          ctx.directives.patch = { ...(ctx.directives.patch || {}), model: cfg.fallback_model };
        }
      }
      return { ok, balance: Number(balance), action: cfg.action || 'reject', text: ok ? '额度充足' : '额度不足' };
    }
    case 'rate_limit': {
      const keyParts = [env.shortcut?.id || 'shortcut', cfg.key || 'user'];
      if (cfg.key === 'api_key') keyParts.push(String(env.apiKeyId || ctx.input?.api_key_id || 'anon'));
      else if (cfg.key === 'model') keyParts.push(String(ctx.input?.model || ctx.request?.body?.model || 'any'));
      else if (cfg.key === 'user') keyParts.push(String(ctx.userId));
      else keyParts.push('global');
      const bucketKey = keyParts.join(':');
      const now = Date.now();
      const windowMs = Math.max(1000, Number(cfg.window_ms) || 60000);
      const limit = Math.max(1, Number(cfg.limit) || 60);
      const list = (rateBuckets.get(bucketKey) || []).filter(ts => now - ts < windowMs);
      let allowed = true;
      if (!env.dryRun) {
        if (list.length >= limit) allowed = false;
        else list.push(now);
        rateBuckets.set(bucketKey, list);
      }
      if (!allowed && (cfg.action || 'reject') === 'reject') {
        ctx.directives.reject = { status: 429, message: `请求过于频繁（每 ${windowMs} 毫秒最多 ${limit} 次）` };
      }
      return { allowed, count: list.length, limit, remaining: Math.max(0, limit - list.length), key: bucketKey, text: allowed ? '通过' : '超限' };
    }
    case 'cache': {
      const key = textOf(interpolate(ctx, cfg.key));
      const ttl = Math.max(0, Number(cfg.ttl_ms) || 60000);
      const op = cfg.operation || 'get_or_set';
      const now = Date.now();
      const hitEntry = cacheStore.get(key);
      const hit = !!(hitEntry && hitEntry.expires > now);
      if (op === 'get') {
        return { hit, value: hit ? hitEntry.value : null, text: hit ? valueToText(hitEntry.value) : '' };
      }
      if (op === 'delete') {
        if (!env.dryRun) cacheStore.delete(key);
        return { deleted: true, key, dryRun: env.dryRun === true };
      }
      const value = interpolate(ctx, cfg.value !== undefined ? cfg.value : ctx.lastOutput);
      if (op === 'set') {
        if (!env.dryRun) cacheStore.set(key, { value, expires: now + ttl });
        return { hit: false, stored: true, value, text: valueToText(value), dryRun: env.dryRun === true };
      }
      if (hit) return { hit: true, value: hitEntry.value, text: valueToText(hitEntry.value) };
      if (!env.dryRun) cacheStore.set(key, { value, expires: now + ttl });
      return { hit: false, stored: !env.dryRun, value, text: valueToText(value), dryRun: env.dryRun === true };
    }
    case 'rewrite_response': {
      const replacements = (cfg.replacements || []).map(item => ({
        find: textOf(interpolate(ctx, item.find)),
        replace: textOf(interpolate(ctx, item.replace)),
      }));
      const redact = (cfg.redact || []).map(p => textOf(interpolate(ctx, p)));
      ctx.directives.responseTransform = { replacements, regex: cfg.regex === true, redact };
      return { replacements, regex: cfg.regex === true, redact, text: '响应改写规则已注册' };
    }
    case 'secret_read': {
      const name = textOf(interpolate(ctx, cfg.name));
      const loaded = await readSecretValue(ctx, env, name);
      const value = loaded !== undefined ? loaded : textOf(interpolate(ctx, cfg.default || ''));
      ctx.variables[name] = value;
      if (value) ctx.registerSecret?.(value);
      return { name, value: '[secret]', text: '[secret]', dryRun: env.dryRun === true };
    }
    case 'storage_set': {
      const key = textOf(interpolate(ctx, cfg.key));
      const value = interpolate(ctx, cfg.value);
      const out = await storageSet(ctx, env, key, value, cfg.ttl_ms);
      return { ...out, text: env.dryRun ? '[preview]' : valueToText(value) };
    }
    case 'storage_get': {
      const key = textOf(interpolate(ctx, cfg.key));
      const found = await storageGet(ctx, env, key);
      const value = found.found ? found.value : interpolate(ctx, cfg.default);
      return { key, found: found.found, value, text: valueToText(value) };
    }
    case 'storage_delete': {
      const key = textOf(interpolate(ctx, cfg.key));
      if (!env.dryRun) {
        await ctx.db.query('DELETE FROM shortcut_state WHERE shortcut_id = $1 AND key = $2', [env.shortcut.id, key]);
      }
      return { key, deleted: true, dryRun: env.dryRun === true, text: '已删除' };
    }
    case 'storage_incr': {
      const key = textOf(interpolate(ctx, cfg.key));
      const amount = Number(cfg.amount === undefined ? 1 : cfg.amount);
      if (env.dryRun) return { key, value: amount, dryRun: true, preview: true, text: String(amount) };
      const found = await storageGet(ctx, env, key);
      const next = (Number(found.found ? found.value : 0) || 0) + amount;
      await storageSet(ctx, env, key, next, 0);
      return { key, value: next, text: String(next) };
    }
    case 'variable_ops': {
      const name = cfg.name;
      const op = cfg.operation || 'delete';
      if (op === 'delete') {
        const prev = ctx.variables[name];
        delete ctx.variables[name];
        return { name, deleted: true, previous: prev, text: '已删除' };
      }
      if (op === 'merge') {
        const incoming = interpolate(ctx, cfg.value);
        const current = ctx.variables[name];
        let merged;
        if (current && typeof current === 'object' && !Array.isArray(current) && incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
          merged = { ...current, ...incoming };
        } else if (typeof current === 'string' && typeof incoming === 'string') {
          merged = `${current}${incoming}`;
        } else {
          merged = incoming;
        }
        ctx.variables[name] = merged;
        return { name, value: merged, text: valueToText(merged) };
      }
      if (op === 'convert') {
        const raw = ctx.variables[name];
        const type = cfg.type || 'string';
        let value = raw;
        if (type === 'string') value = valueToText(raw);
        else if (type === 'number') value = Number(raw);
        else if (type === 'boolean') value = ['true', '1', 'yes', 'on'].includes(String(raw).toLowerCase());
        else if (type === 'json') value = parseJsonMaybe(raw);
        ctx.variables[name] = value;
        return { name, value, text: valueToText(value) };
      }
      return { name, text: '' };
    }
    default:
      return undefined;
  }
}

function formatDate(date, format, timezone) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const parts = timezone ? (() => {
    try {
      const f = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
      const p = Object.fromEntries(f.formatToParts(date).map(x => [x.type, x.value]));
      return { y: p.year, M: p.month, d: p.day, H: p.hour === '24' ? '00' : p.hour, m: p.minute, s: p.second };
    } catch (_) { return null; }
  })() : null;
  const y = parts ? parts.y : String(date.getFullYear());
  const M = parts ? parts.M : pad(date.getMonth() + 1);
  const d = parts ? parts.d : pad(date.getDate());
  const H = parts ? parts.H : pad(date.getHours());
  const m = parts ? parts.m : pad(date.getMinutes());
  const s = parts ? parts.s : pad(date.getSeconds());
  return String(format)
    .replace(/YYYY/g, y).replace(/MM/g, M).replace(/DD/g, d)
    .replace(/HH/g, H).replace(/mm/g, m).replace(/ss/g, s);
}

module.exports = {
  handleAction,
  resetRuntimeState,
  parseRssXml,
  parseJsonMaybe,
  extractJsonBlock,
  stripHtml,
  safeMathExpression,
  cosineSimilarity,
  fetchUrl,
  storageSet,
  storageGet,
  readSecretValue,
  sleep,
};
