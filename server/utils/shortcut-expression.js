'use strict';

// 快捷指令表达式与过滤器：在原有 {{path}} 插值基础上支持管道过滤器与内置时间变量。

function valueToText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch (_) { return String(value); }
}

function toText(value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.text === 'string') return value.text;
  return valueToText(value);
}

function getPath(obj, path) {
  if (!path) return obj;
  const parts = String(path)
    .split('.')
    .map(p => p.replace(/\[(\d+)\]/g, '.$1'))
    .join('.')
    .split('.')
    .filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null) return undefined;
    if (typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function resolvePath(ctx, rawPath) {
  const path = String(rawPath || '').trim();
  if (!path) return '';
  if (path === 'input') return ctx.input;
  if (path === 'trigger') return ctx.trigger;
  if (path === 'last' || path === 'prev' || path === 'previous') return ctx.lastOutput;
  if (path === 'request') return ctx.request || null;
  if (path === 'secrets') return ctx.secrets || {};
  if (path.startsWith('input.') || path.startsWith('input[')) return getPath(ctx.input, path.slice(6));
  if (path.startsWith('trigger.')) return getPath(ctx.trigger, path.slice(8));
  if (path.startsWith('last.')) return getPath(ctx.lastOutput, path.slice(5));
  if (path.startsWith('prev.')) return getPath(ctx.lastOutput, path.slice(5));
  if (path.startsWith('previous.')) return getPath(ctx.lastOutput, path.slice(9));
  if (path.startsWith('steps.')) {
    const rest = path.slice(6);
    const dot = rest.indexOf('.');
    if (dot < 0) return ctx.stepOutputs.get(rest);
    const id = rest.slice(0, dot);
    return getPath(ctx.stepOutputs.get(id), rest.slice(dot + 1));
  }
  if (path.startsWith('vars.')) return getPath(ctx.variables, path.slice(5));
  if (path.startsWith('variables.')) return getPath(ctx.variables, path.slice(10));
  if (path.startsWith('secrets.')) return getPath(ctx.secrets || {}, path.slice(8));
  if (ctx.variables && Object.prototype.hasOwnProperty.call(ctx.variables, path)) return ctx.variables[path];
  if (path === 'now') return new Date().toISOString();
  if (path === 'today') return new Date().toISOString().slice(0, 10);
  return '';
}

function splitPipes(text) {
  const parts = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === quote && text[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '|') {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts;
}

function unquote(value) {
  const text = String(value == null ? '' : value).trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\(["'])/g, '$1');
  }
  return text;
}

function splitArgs(text) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === quote && text[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ':') { out.push(unquote(cur)); cur = ''; continue; }
    cur += ch;
  }
  out.push(unquote(cur));
  return out;
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function applyFilter(value, spec) {
  const raw = String(spec || '').trim();
  if (!raw) return value;
  const colon = raw.indexOf(':');
  const name = (colon < 0 ? raw : raw.slice(0, colon)).trim().toLowerCase();
  const argText = colon < 0 ? '' : raw.slice(colon + 1);
  const args = argText ? splitArgs(argText) : [];
  const text = valueToText(value);
  switch (name) {
    case 'trim': return text.trim();
    case 'upper': return text.toUpperCase();
    case 'lower': return text.toLowerCase();
    case 'length': return Array.isArray(value) ? value.length : (value && typeof value === 'object' ? Object.keys(value).length : text.length);
    case 'truncate': {
      const n = Math.max(0, toNumber(args[0], 100));
      return text.length > n ? `${text.slice(0, Math.max(0, n - 1))}…` : text;
    }
    case 'default': return (value === undefined || value === null || value === '') ? (args[0] ?? '') : value;
    case 'join': return Array.isArray(value) ? value.map(valueToText).join(args[0] ?? ',') : text;
    case 'split': return text.split(args[0] ?? ',');
    case 'first': return Array.isArray(value) ? value[0] : text.slice(0, 1);
    case 'last': return Array.isArray(value) ? value[value.length - 1] : text.slice(-1);
    case 'replace': return text.split(args[0] ?? '').join(args[1] ?? '');
    case 'number': return toNumber(value, 0);
    case 'string': return text;
    case 'boolean': return ['true', '1', 'yes', 'on'].includes(text.toLowerCase());
    case 'json': try { return JSON.parse(text); } catch (_) { return value; }
    case 'keys': return value && typeof value === 'object' ? Object.keys(value) : [];
    case 'values': return value && typeof value === 'object' ? Object.values(value) : [];
    case 'reverse': return Array.isArray(value) ? value.slice().reverse() : text.split('').reverse().join('');
    case 'unique': return Array.isArray(value) ? [...new Set(value)] : value;
    case 'sort': return Array.isArray(value) ? value.slice().sort((a, b) => String(a).localeCompare(String(b))) : value;
    case 'sum': return Array.isArray(value) ? value.reduce((acc, item) => acc + toNumber(item), 0) : toNumber(value);
    case 'avg': {
      const list = Array.isArray(value) ? value.map(v => toNumber(v)) : [toNumber(value)];
      return list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0;
    }
    case 'min': {
      const list = Array.isArray(value) ? value.map(v => toNumber(v)) : [toNumber(value)];
      return list.length ? Math.min(...list) : 0;
    }
    case 'max': {
      const list = Array.isArray(value) ? value.map(v => toNumber(v)) : [toNumber(value)];
      return list.length ? Math.max(...list) : 0;
    }
    case 'abs': return Math.abs(toNumber(value));
    case 'round': {
      const p = Math.max(0, Math.min(10, toNumber(args[0], 0)));
      const f = 10 ** p;
      return Math.round(toNumber(value) * f) / f;
    }
    case 'add': return toNumber(value) + toNumber(args[0]);
    case 'sub': return toNumber(value) - toNumber(args[0]);
    case 'mul': return toNumber(value) * toNumber(args[0]);
    case 'div': return toNumber(value) / (toNumber(args[0], 1) || 1);
    case 'base64': return Buffer.from(text, 'utf8').toString('base64');
    case 'urlencode': return encodeURIComponent(text);
    case 'date': {
      const d = new Date(text);
      if (Number.isNaN(d.getTime())) return text;
      return d.toISOString().slice(0, 10);
    }
    case 'now': return new Date().toISOString();
    default: return value;
  }
}

function evalExpression(ctx, expr) {
  const parts = splitPipes(String(expr || '').trim());
  const path = parts.shift() || '';
  let value = resolvePath(ctx, path);
  for (const filter of parts) value = applyFilter(value, filter);
  return value;
}

function interpolateString(ctx, template) {
  const text = String(template == null ? '' : template);
  const exact = /^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$/.exec(text);
  if (exact) {
    const value = evalExpression(ctx, exact[1]);
    return value === undefined ? '' : value;
  }
  return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, expr) => toText(evalExpression(ctx, expr)));
}

function interpolate(ctx, value) {
  if (typeof value === 'string') return interpolateString(ctx, value);
  if (Array.isArray(value)) return value.map(item => interpolate(ctx, item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolate(ctx, v);
    return out;
  }
  return value;
}

function compareSingle(ctx, condition) {
  if (!condition || typeof condition !== 'object') return false;
  const leftRaw = interpolate(ctx, condition.value);
  const right = interpolate(ctx, condition.compare);
  const op = String(condition.op || 'equals');
  const leftText = valueToText(leftRaw).trim();
  const rightText = valueToText(right).trim();
  if (op === 'exists') return leftRaw !== undefined && leftRaw !== null && leftText !== '';
  if (op === 'empty') return leftText === '';
  if (op === 'equals') return typeof leftRaw === 'object' ? JSON.stringify(leftRaw) === JSON.stringify(right) : leftText === rightText;
  if (op === 'not_equals') return typeof leftRaw === 'object' ? JSON.stringify(leftRaw) !== JSON.stringify(right) : leftText !== rightText;
  if (op === 'contains') return leftText.toLowerCase().includes(rightText.toLowerCase());
  if (op === 'not_contains') return !leftText.toLowerCase().includes(rightText.toLowerCase());
  const ln = Number(leftRaw);
  const rn = Number(right);
  if (!Number.isFinite(ln) || !Number.isFinite(rn)) return false;
  if (op === 'gt') return ln > rn;
  if (op === 'gte') return ln >= rn;
  if (op === 'lt') return ln < rn;
  if (op === 'lte') return ln <= rn;
  return false;
}

function compareCondition(ctx, condition) {
  if (!condition || typeof condition !== 'object') return false;
  if (Array.isArray(condition.all)) return condition.all.every(c => compareCondition(ctx, c));
  if (Array.isArray(condition.any)) return condition.any.some(c => compareCondition(ctx, c));
  if (condition.not && typeof condition.not === 'object') return !compareCondition(ctx, condition.not);
  return compareSingle(ctx, condition);
}

module.exports = {
  valueToText,
  toText,
  getPath,
  resolvePath,
  applyFilter,
  evalExpression,
  interpolateString,
  interpolate,
  compareSingle,
  compareCondition,
};
