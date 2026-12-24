'use strict';

// 脱敏匹配与替换核心：把 options（来自 config.js 的配置）作用在文本/JSON 上，
// 返回脱敏结果与命中记录。重叠区间消解：起点靠前优先；同起点时更长优先；
// 同起点同长度时内置规则优先于自定义规则，自定义规则优先于已脱敏过的已知值。

const {
  builtinRules,
  compileCustomRules,
  getPluginRules,
  getPluginRulesVersion,
  PERSONAL_KINDS,
  PERSONAL_CATEGORIES,
} = require('./rules');
const {
  PLACEHOLDER_RE,
  placeholderFor,
  knownSpans,
  hint,
} = require('./placeholders');

const OPAQUE_KEYS = new Set(['signature', 'encrypted_content', 'thoughtSignature']);

function isPersonalCategoryOn(options, catId) {
  const cat = PERSONAL_CATEGORIES.find((c) => c.id === catId);
  if (!cat) return false;
  const kinds = options.kinds;
  if (!kinds || typeof kinds !== 'object') return cat.defaultOn;
  let anyExplicit = false;
  for (const k of cat.kinds) {
    if (Object.prototype.hasOwnProperty.call(kinds, k) || Object.prototype.hasOwnProperty.call(kinds, catId)) {
      anyExplicit = true;
    }
  }
  if (!anyExplicit) return cat.defaultOn;
  if (Object.prototype.hasOwnProperty.call(kinds, catId)) return kinds[catId] === true;
  return cat.kinds.some((k) => kinds[k] === true);
}

const OPTIONS_CACHE_LIMIT = 64;
const optionsCache = new Map();

function optionsCacheKey(options) {
  return JSON.stringify({
    enabled: options.enabled === true,
    secrets: options.secrets !== false,
    personal: options.personal === true,
    kinds: options.kinds || null,
    words: Array.isArray(options.words) ? options.words : [],
    wordsAnyCase: options.wordsAnyCase === true,
    wordsWhole: options.wordsWhole === true,
    rules: Array.isArray(options.rules) ? options.rules : [],
    actions: options.actions && typeof options.actions === 'object' ? options.actions : {},
    allow: Array.isArray(options.allow) ? options.allow : [],
    pluginRules: options.pluginRules !== false,
    pluginRulesVersion: getPluginRulesVersion(),
  });
}

function clearOptionsCache() {
  optionsCache.clear();
}

function buildOptions(options = {}) {
  let key;
  try { key = optionsCacheKey(options); } catch { key = null; }
  if (key !== null && optionsCache.has(key)) {
    return optionsCache.get(key);
  }
  const built = buildOptionsUncached(options);
  if (key !== null) {
    if (optionsCache.size >= OPTIONS_CACHE_LIMIT) {
      const oldest = optionsCache.keys().next().value;
      optionsCache.delete(oldest);
    }
    optionsCache.set(key, built);
  }
  return built;
}

function buildOptionsUncached(options) {
  const allow = new Set((Array.isArray(options.allow) ? options.allow : [])
    .map((v) => String(v || '').trim().toLowerCase())
    .filter(Boolean));
  const actions = options.actions && typeof options.actions === 'object' ? options.actions : {};
  const rules = [];
  const secrets = options.secrets !== false;
  const personal = options.personal === true;
  for (const rule of builtinRules) {
    if (rule.personal) {
      if (!personal) continue;
      if (!isPersonalCategoryOn(options, rule.personal)) continue;
    } else if (!secrets) {
      continue;
    }
    rules.push(rule);
  }
  const custom = compileCustomRules(options.rules);
  for (const rule of custom) rules.push(rule);
  // 插件提供的脱敏规则：除非显式关闭 pluginRules，否则追加（order 靠后，不抢占内置规则）
  if (options.pluginRules !== false) {
    for (const rule of getPluginRules()) rules.push(rule);
  }
  return {
    secrets,
    personal,
    rules,
    words: (Array.isArray(options.words) ? options.words : [])
      .map((w) => String(w || '').trim())
      .filter((w) => w.length >= 2),
    wordsAnyCase: options.wordsAnyCase === true,
    wordsWhole: options.wordsWhole === true,
    allow,
    actions,
    enabled: options.enabled === true,
  };
}

function wordSpans(text, opts) {
  const out = [];
  const s = text;
  let hayLower = null;
  for (const word of opts.words) {
    const needle = opts.wordsAnyCase ? word.toLowerCase() : word;
    const hay = opts.wordsAnyCase ? (hayLower = hayLower ?? s.toLowerCase()) : s;
    // 大小写转换可能改变长度（极少数名字符），长度不同时退回逐字寻找
    if (hay.length !== s.length) {
      const re = new RegExp(escapeRegExp(word), opts.wordsAnyCase ? 'giu' : 'gu');
      let m;
      while ((m = re.exec(s))) {
        if (opts.wordsWhole && !wholeWord(s, m.index, m.index + m[0].length)) continue;
        out.push({ start: m.index, end: m.index + m[0].length, kind: 'TERM', word: word, order: -1 });
        if (m[0].length === 0) re.lastIndex += 1;
      }
      continue;
    }
    let from = 0;
    while (from <= hay.length - needle.length) {
      const at = hay.indexOf(needle, from);
      if (at < 0) break;
      const end = at + needle.length;
      if (!opts.wordsWhole || wholeWord(s, at, end)) {
        out.push({ start: at, end, kind: 'TERM', word, order: -1 });
        from = end;
      } else {
        from = at + 1;
      }
    }
  }
  return out;
}

function wholeWord(s, a, b) {
  const word = /[\p{L}\p{N}_]/u;
  if (a > 0 && word.test(s[a - 1])) return false;
  if (b < s.length && word.test(s[b])) return false;
  return true;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rulePassesPrefilter(text, lowerRef, rule) {
  if (rule.requires && !rule.requires.every((s) => text.includes(s))) return false;
  if (rule.requiresAny && !rule.requiresAny.some((s) => text.includes(s))) return false;
  if (rule.requiresAnyCI) {
    if (lowerRef.value === null) lowerRef.value = text.toLowerCase();
    if (!rule.requiresAnyCI.some((s) => lowerRef.value.includes(s))) return false;
  }
  return true;
}

function ruleSpans(text, opts) {
  const out = [];
  const lowerRef = { value: null };
  for (const rule of opts.rules) {
    if (!rulePassesPrefilter(text, lowerRef, rule)) continue;
    if (rule.find) {
      for (const sp of rule.find(text)) {
        if (rule.check && !rule.check(sp.value, text, sp.start, sp.end)) continue;
        out.push({ start: sp.start, end: sp.end, kind: rule.kind, order: rule.order, value: sp.value });
      }
      continue;
    }
    const re = rule.re;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      let start;
      let end;
      let value;
      if (rule.group && m[rule.group] !== undefined) {
        const offset = m[0].indexOf(m[rule.group]);
        start = m.index + offset;
        end = start + m[rule.group].length;
        value = m[rule.group];
      } else {
        start = m.index;
        end = m.index + m[0].length;
        value = m[0];
      }
      if (rule.check && !rule.check(value, text, start, end)) continue;
      out.push({ start, end, kind: rule.kind, order: rule.order, value });
    }
  }
  return out;
}

function placeholderRanges(text) {
  if (!text.includes('{{')) return null;
  const ranges = [];
  PLACEHOLDER_RE.lastIndex = 0;
  let m;
  while ((m = PLACEHOLDER_RE.exec(text)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function overlapsRanges(ranges, a, b) {
  if (!ranges) return false;
  for (const range of ranges) {
    if (range[0] >= b) break;
    if (a < range[1] && b > range[0]) return true;
  }
  return false;
}

// maskText 替换 text 中的敏感值。ctx 累积 hits 与 blocked 状态；cfg.options 已由 buildOptions 生成。
function maskText(text, opts, ctx) {
  if (typeof text !== 'string' || text.length < 3) return text;
  if (opts.allow.size > 0) {
    // 整段即白名单值时直接放行
    if (opts.allow.has(text.trim().toLowerCase())) return text;
  }
  let spans = [];
  if (opts.words.length > 0) spans.push(...wordSpans(text, opts));
  spans.push(...ruleSpans(text, opts));
  spans.push(...knownSpans(text));

  if (spans.length === 0) return text;

  // 排序：起点升序、更长优先、order 升序
  spans.sort((x, y) => x.start - y.start || (y.end - y.start) - (x.end - x.start) || x.order - y.order);

  const phRanges = placeholderRanges(text);
  const accepted = [];
  let next = 0;
  for (const sp of spans) {
    if (sp.start < next) continue;
    if (overlapsRanges(phRanges, sp.start, sp.end)) continue;
    const value = sp.value || text.slice(sp.start, sp.end);
    if (opts.allow.has(value.trim().toLowerCase())) {
      next = sp.end;
      continue;
    }
    accepted.push({ ...sp, value });
    next = sp.end;
  }
  if (accepted.length === 0) return text;

  const parts = [];
  let pos = 0;
  let changed = false;
  let delta = 0;
  for (const sp of accepted) {
    const action = opts.actions[sp.kind] === 'warn' || opts.actions[sp.kind] === 'block'
      ? opts.actions[sp.kind] : 'mask';
    const personal = PERSONAL_KINDS.has(sp.kind);
    const { head, len } = hint(sp.kind, sp.value, personal);
    if (action === 'warn') {
      if (ctx && ctx.hits) {
        ctx.hits.push({
          kind: sp.kind, action: 'warn', head, len,
          start: sp.start + delta, end: sp.end + delta,
        });
      }
      continue; // 原文保留
    }
    const placeholder = placeholderFor(sp.kind, sp.value, ctx?.remember !== false);
    const outStart = sp.start + delta;
    delta += placeholder.length - (sp.end - sp.start);
    if (action === 'block' && ctx) {
      ctx.blocked = ctx.blocked || { kind: sp.kind, head, len };
    }
    if (ctx && ctx.hits) {
      ctx.hits.push({
        kind: sp.kind, action, head, len, placeholder,
        start: outStart, end: outStart + placeholder.length,
      });
    }
    parts.push(text.slice(pos, sp.start), placeholder);
    pos = sp.end;
    changed = true;
  }
  if (!changed) return text;
  parts.push(text.slice(pos));
  return parts.join('');
}

function maskString(value, opts, ctx, { json = false } = {}) {
  if (typeof value !== 'string' || !value) return value;
  if (json) {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(value);
        const masked = maskJsonValue(parsed, opts, ctx);
        if (masked === parsed) return value;
        return JSON.stringify(masked);
      } catch { /* 非 JSON，按文本处理 */ }
    }
  }
  return maskText(value, opts, ctx);
}

// 透明字段豁免按协议位置判断，绝不按字段名一刀切：签名/加密内容只在
// 对应的 thinking/reasoning 块里跳过，工具调用参数里的同名 key 仍要脱敏。
function isOpaqueValue(key, parent, value, grand) {
  if (typeof value !== 'string') return false;
  if (key === 'thoughtSignature') return true;
  if (key === 'signature') {
    return !!parent && (parent.type === 'thinking' || parent.type === 'redacted_thinking');
  }
  if (key === 'encrypted_content') {
    return !!parent && (parent.type === 'reasoning' || parent.type === 'reasoning_item' || grand === 'reasoning');
  }
  if (key === 'data' && parent) {
    if (parent.media_type || parent.mime_type || parent.type === 'base64' || parent.type === 'redacted_thinking') return true;
    if (grand && grand.source) return true;
  }
  if ((key === 'file_data' || key === 'b64_json') && parent) return true;
  if (key === 'image_url' && value.startsWith('data:')) return true;
  if (/^data:(?:image|audio|video|application\/pdf|application\/octet-stream)[^,]*;base64,/i.test(value)) return true;
  if (key === 'url' && /^data:(?:image|audio|video)\//i.test(value)) return true;
  return false;
}

// maskJsonValue 递归遍历请求体 JSON；返回新值（不修改入参）。
function maskJsonValue(node, opts, ctx, key = '', parent = null, grand = null) {
  if (typeof node === 'string') {
    if (isOpaqueValue(key, parent, node, grand)) return node;
    // 工具调用参数：OpenAI / Responses 里 arguments 是 JSON 文本，按其 JSON 结构逐字段脱敏
    const isToolArgs = key === 'arguments' && /^\s*[\[{]/.test(node);
    return maskString(node, opts, ctx, { json: isToolArgs });
  }
  if (Array.isArray(node)) {
    let changed = false;
    const out = node.map((item) => {
      const next = maskJsonValue(item, opts, ctx, key, parent, grand);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : node;
  }
  if (node && typeof node === 'object') {
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      const next = maskJsonValue(v, opts, ctx, k, node, parent?.type || key);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : node;
  }
  return node;
}

// preview 使用 tag 计算占位符但不写入内存值表，避免影响线上请求的还原与已知值缓存。
function previewText(text, options) {
  const opts = buildOptions(options);
  const ctx = { remember: false, hits: [], blocked: null };
  const masked = maskText(String(text || ''), opts, ctx);
  return { masked, hits: ctx.hits };
}

// effectiveOptions 合并单 key 覆盖（mask_mode: inherit | on | off）。
function resolveEffective(config, keyMaskMode) {
  const mode = keyMaskMode === 'on' || keyMaskMode === 'off' || keyMaskMode === 'inherit' ? keyMaskMode : 'inherit';
  if (mode === 'off') return { enabled: false, config };
  if (mode === 'on') {
    if (config && config.enabled) return { enabled: true, config };
    // 全局关闭但 Key 强制开启：使用默认规则（机密数据开启、个人信息关闭、无自定义）
    const defaults = {
      enabled: true,
      secrets: true,
      personal: false,
      kinds: null,
      words: [],
      wordsAnyCase: false,
      wordsWhole: false,
      rules: [],
      actions: {},
      allow: [],
    };
    if (config && config.enabled === false) {
      // 继承用户的机密列表/自定义词等，但至少打开机密数据
      return { enabled: true, config: { ...config, enabled: true, secrets: config.secrets !== false } };
    }
    return { enabled: true, config: defaults };
  }
  return { enabled: !!(config && config.enabled), config };
}

module.exports = {
  buildOptions,
  clearOptionsCache,
  maskText,
  maskJsonValue,
  previewText,
  resolveEffective,
  isPersonalCategoryOn,
};
