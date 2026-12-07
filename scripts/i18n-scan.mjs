#!/usr/bin/env node
/**
 * CrewRouter i18n full-coverage scanner.
 *
 * Scans every served page under public/pages/*.html and every module under
 * public/js/**\/*.js, reporting Chinese strings that are not wired through the
 * i18n layer (`data-i18n` / `data-i18n-*` in HTML, `t()` / `I18N.t()` in JS).
 *
 * Catalog source-of-truth: lang/zh.json (Chinese source strings as keys) and
 * lang/en.json (translations). The live catalog served by /api/i18n/catalog is
 * merged on top at runtime, but the on-disk files are the offline fallback and
 * the thing this script can verify.
 *
 * Usage:
 *   node scripts/i18n-scan.mjs             human-readable report
 *   node scripts/i18n-scan.mjs --json      machine-readable report
 *   node scripts/i18n-scan.mjs --check     exit 1 when gaps exist (CI gate)
 *   node scripts/i18n-scan.mjs --write     merge safely-wrappable keys into catalogs
 *   node scripts/i18n-scan.mjs --verbose   include every finding
 *
 * Scope defaults to public/. BloraRouter/web is a separate React app with its
 * own i18n pipeline and is intentionally excluded.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGES_DIR = path.join(ROOT, 'public', 'pages');
const JS_DIR = path.join(ROOT, 'public', 'js');
const LANG_DIR = path.join(ROOT, 'lang');
const IGNORE_PATH = path.join(ROOT, 'scripts', 'i18n-ignore.json');

const CJK = /[\u4e00-\u9fff]/;
const ATTRIBUTES = ['placeholder', 'title', 'aria-label', 'alt', 'label'];
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);

const argv = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')));
const has = (flag) => argv.has(flag);

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function walk(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function loadIgnore() {
  const raw = loadJson(IGNORE_PATH, {});
  const compile = (list) => (list || []).map((item) => {
    if (typeof item !== 'string') return null;
    if (item.startsWith('re:')) {
      try { return new RegExp(item.slice(3)); } catch (e) { return null; }
    }
    return item;
  }).filter(Boolean);
  const strings = compile(raw.strings);
  const files = (raw.files || []).map(String);
  return {
    matchesString(value) {
      return strings.some((m) => (m instanceof RegExp ? m.test(value) : m === value));
    },
    matchesFile(file) {
      const r = rel(file);
      return files.some((frag) => r === frag || r.includes(frag));
    },
  };
}

/** Parse attributes from a complete tag string (including angle brackets). */
function parseAttrs(tagText) {
  const attrs = Object.create(null);
  const body = tagText.replace(/^<\s*\/?\s*[^\s/>]+/, '').replace(/\/?>\s*$/, '');
  const re = /([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(body))) {
    const name = m[1].toLowerCase();
    attrs[name] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function findTagEnd(text, start) {
  let quote = null;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function normalizedText(value) {
  return value.replace(/\s+/g, ' ').trim();
}

/** Extract translatable text fragments from an HTML string literal. */
function htmlFragments(raw) {
  const fragments = [];
  if (!/[<>]/.test(raw)) {
    const text = normalizedText(raw);
    if (text && CJK.test(text)) fragments.push(text);
    return fragments;
  }
  for (const part of raw.split(/(<[^>]*>)/)) {
    if (part.startsWith('<')) {
      // Complete tag: only the i18n-able attribute values. The boundary keeps
      // `data-i18n-placeholder="..."` from matching as `placeholder="..."`.
      for (const m of part.matchAll(/(?:^|\s)(placeholder|title|aria-label|alt|label)\s*=\s*"([^"]*)"/g)) {
        const text = normalizedText(m[2]);
        if (text && CJK.test(text)) fragments.push(text);
      }
      continue;
    }
    // Rendered text sits between the last '>' (or start) and the next '<'.
    // Text before/after is the tail of a tag that spans an interpolation.
    const lastGt = part.lastIndexOf('>');
    const start = lastGt + 1;
    const nextLt = part.indexOf('<', start);
    const end = nextLt === -1 ? part.length : nextLt;
    const text = normalizedText(part.slice(start, end));
    if (text && CJK.test(text)) fragments.push(text);
  }
  return [...new Set(fragments)];
}

/* ------------------------------------------------------------------ */
/* JS scanning                                                         */
/* ------------------------------------------------------------------ */

function unescapeBody(body) {
  return body
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '\r')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\`/g, '`')
    .replace(/\\\\/g, '\\');
}

const COMPARISON_OPS = new Set(['==', '===', '!=', '!==', '<', '>', '<=', '>=']);
const COMPARISON_METHODS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'match', 'test', 'localeCompare', 'search']);
const DATA_PROPERTY_KEYS = new Set([
  'value', 'id', 'key', 'type', 'status', 'code', 'action', 'event', 'method',
  'href', 'url', 'path', 'selector', 'attr', 'dataset', 'field', 'route', 'hash',
]);

/** True when the literal is compared/used as data rather than rendered. */
function isDataUsage(ancestors, node) {
  const parent = ancestors[ancestors.length - 1];
  const grand = ancestors[ancestors.length - 2];
  if (parent?.type === 'BinaryExpression' && COMPARISON_OPS.has(parent.operator) &&
      (parent.left === node || parent.right === node)) return true;
  if (parent?.type === 'SwitchCase' && parent.test === node) return true;
  if (parent?.type === 'CallExpression' && parent.arguments?.includes(node)) {
    const callee = parent.callee;
    if (callee.type === 'MemberExpression' && !callee.computed &&
        callee.property.type === 'Identifier' && COMPARISON_METHODS.has(callee.property.name)) return true;
  }
  if (parent?.type === 'Property' && parent.value === node && !parent.computed &&
      parent.key.type === 'Identifier' && DATA_PROPERTY_KEYS.has(parent.key.name)) return true;
  if (parent?.type === 'ArrayExpression' && grand?.type === 'CallExpression' &&
      grand.callee.type === 'MemberExpression' && !grand.callee.computed &&
      ['includes', 'indexOf'].includes(grand.callee.property.name)) return true;
  return false;
}

function isSelectorLike(raw) {
  if (/^[.[\]a-zA-Z0-9_"'=\s,:#>~+*\\-]+$/.test(raw) && !CJK.test(raw.replace(/"[^"]*"/g, ''))) return true;
  if (/^[.[]/.test(raw) && /[\[\]]/.test(raw)) return true;
  if (/^(querySelector|getElementById|closest|matches)\b/.test(raw)) return true;
  return false;
}

function isUrlLike(raw) {
  return /^(https?:|data:|mailto:|\/|\.{1,2}\/|#)/.test(raw) || /^[\w.-]+\.(?:js|css|json|html|svg|png)(?:[?#].*)?$/.test(raw);
}

/** Strings that are copied code/config rather than short UI labels. */
function isCodeLike(raw) {
  const s = raw.trim();
  // Multi-line HTML templates are UI markup, not copied code.
  if (/<[a-zA-Z!/][^>]*>/.test(s)) return false;
  if (/^(?:#|\/\/|\$ |echo |export |set |curl |npm |node |git |pip |docker )/.test(s)) return true;
  if (/\n/.test(s) && /[=;{}]/.test(s)) return true;
  if (/^[{[].*[}\]]$/s.test(s) && /["':,]/.test(s)) return true;
  if (/\b(?:function|const|let|var)\s+[A-Za-z_$]/.test(s)) return true;
  // Single-line JS/config snippets embedded in labels or placeholders.
  if (/console\.(?:log|error|warn|info|debug)\s*\(|process\.(?:exit|env)\b|require\s*\(|JSON\.(?:parse|stringify)\s*\(|=>|\btypeof\s+[A-Za-z_$]/.test(s)) return true;
  return false;
}

const TRANSLATOR_NAMES = new Set(['t', 'tr', 'translate', '__']);
const CONSOLE_METHODS = new Set(['log', 'warn', 'error', 'info', 'debug', 'trace']);

function isTranslatorCallee(callee) {
  if (!callee) return false;
  if (callee.type === 'Identifier') return TRANSLATOR_NAMES.has(callee.name) || callee.name === 'AdminLibraryText';
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    const name = callee.property.name;
    return name === 't' || name === 'translate' || name === 'AdminLibraryText';
  }
  return false;
}

function isTranslatorArgument(parent, node) {
  return parent?.type === 'CallExpression' && parent.arguments?.[0] === node && isTranslatorCallee(parent.callee);
}

/** True when the node is the value assigned to `*.dataset.i18n*` or setAttribute('data-i18n*'). */
function isI18nAttributeValue(parent, node) {
  if (!parent) return false;
  if (parent.type === 'AssignmentExpression' && parent.right === node &&
      parent.left.type === 'MemberExpression' && !parent.left.computed &&
      parent.left.property.type === 'Identifier' && parent.left.property.name.startsWith('i18n')) {
    return true;
  }
  if (parent.type === 'CallExpression' && parent.arguments?.[1] === node &&
      parent.callee.type === 'MemberExpression' && !parent.callee.computed &&
      parent.callee.property.name === 'setAttribute' &&
      parent.arguments[0]?.type === 'Literal' && typeof parent.arguments[0].value === 'string' &&
      parent.arguments[0].value.startsWith('data-i18n')) {
    return true;
  }
  return false;
}

function isInsideConsoleCall(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i];
    if (node.type !== 'CallExpression') continue;
    const callee = node.callee;
    if (callee.type === 'MemberExpression' && !callee.computed &&
        callee.object.type === 'Identifier' && callee.object.name === 'console' &&
        callee.property.type === 'Identifier' && CONSOLE_METHODS.has(callee.property.name)) {
      return true;
    }
  }
  return false;
}

function walkAst(node, ancestors, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, ancestors);
  const next = ancestors.concat(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') walkAst(child, next, visit);
    } else if (value && typeof value.type === 'string') {
      walkAst(value, next, visit);
    }
  }
}

function parseJs(text) {
  try {
    return parse(text, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true });
  } catch (e) {
    try {
      return parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true });
    } catch (e2) {
      return null;
    }
  }
}

/** @returns {Array<{file,line,kind,key,raw,attr?}>} */
function scanJsText(file, text, ignore, lineOffset = 0, kindPrefix = 'js') {
  const findings = [];
  const ast = parseJs(text);
  if (!ast) return [{ file, line: 1, kind: 'parse-error', key: file, raw: file }];

  const push = (line, kind, key, raw, extra = {}) => {
    if (!key || !CJK.test(key) || key.length > 300) return;
    if (ignore.matchesString(key)) return;
    findings.push({ file, line, kind, key, raw, ...extra });
  };

  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== 'Literal' && node.type !== 'TemplateLiteral') return;
    const parent = ancestors[ancestors.length - 1] || null;
    const line = node.loc.start.line + lineOffset;

    if (node.type === 'Literal') {
      if (typeof node.value !== 'string' || !CJK.test(node.value)) return;
      if (isTranslatorArgument(parent, node) || isI18nAttributeValue(parent, node)) return;
      if (parent?.type === 'Property' && parent.key === node && !parent.computed) return;
      if ((parent?.type === 'MethodDefinition' || parent?.type === 'PropertyDefinition') && parent.key === node) return;
      if (parent?.type === 'MemberExpression' && parent.property === node) return;
      if (isDataUsage(ancestors, node)) {
        findings.push({ file, line, kind: 'skip', key: node.value, raw: node.value });
        return;
      }
      if (isInsideConsoleCall(ancestors)) {
        push(line, 'console', node.value, node.value);
        return;
      }
      if (isSelectorLike(node.value) || isUrlLike(node.value) || isCodeLike(node.value)) {
        findings.push({ file, line, kind: 'skip', key: node.value, raw: node.value });
        return;
      }
      const fragments = htmlFragments(node.value);
      const extra = { start: node.start, end: node.end, quote: node.raw?.[0] || '', hasMarkup: /[<>]/.test(node.value) };
      if (!extra.hasMarkup) {
        push(line, kindPrefix, normalizedText(node.value), node.value, extra);
      } else {
        for (const key of fragments) push(line, kindPrefix, key, node.value, extra);
      }
      return;
    }

    // Template literal: static quasis only; interpolations are expressions.
    if (isTranslatorArgument(parent, node)) return;
    if (isDataUsage(ancestors, node)) {
      findings.push({ file, line, kind: 'skip', key: '[template]', raw: '[template]' });
      return;
    }
    const hasExpressions = node.expressions.length > 0;
    for (const quasi of node.quasis) {
      const raw = quasi.value.cooked ?? quasi.value.raw;
      if (!raw || !CJK.test(raw)) continue;
      if (isCodeLike(raw)) {
        findings.push({ file, line, kind: 'skip', key: raw, raw });
        continue;
      }
      const fragments = htmlFragments(raw);
      const extra = {
        quasiStart: quasi.start, quasiEnd: quasi.end,
        hasMarkup: /[<>]/.test(raw), hasExpressions,
      };
      if (!extra.hasMarkup) {
        push(line, hasExpressions ? (kindPrefix === 'inline-js' ? 'inline-js' : 'template') : kindPrefix, normalizedText(raw), raw, extra);
      } else {
        for (const key of fragments) push(line, hasExpressions ? (kindPrefix === 'inline-js' ? 'inline-js' : 'template') : kindPrefix, key, raw, extra);
      }
    }
  });
  return findings;
}

/* ------------------------------------------------------------------ */
/* HTML scanning                                                       */
/* ------------------------------------------------------------------ */

function scanHtmlFile(file, ignore) {
  const text = fs.readFileSync(file, 'utf8');
  const findings = [];
  const lower = text.toLowerCase();
  const stack = [];
  let i = 0;

  const inheritedI18n = () => stack.some((entry) => entry.i18n);
  const inSvg = () => stack.some((entry) => entry.tag === 'svg');

  while (i < text.length) {
    const lt = text.indexOf('<', i);
    const textEnd = lt === -1 ? text.length : lt;
    if (textEnd > i && !inheritedI18n() && !inSvg()) {
      const value = normalizedText(text.slice(i, textEnd));
      if (value && CJK.test(value) && value.length <= 200 && !isCodeLike(value) && !ignore.matchesString(value)) {
        const parent = stack[stack.length - 1];
        findings.push({
          file, line: lineAt(text, i), kind: 'html-text', key: value, raw: value,
          start: i, end: textEnd, parent: parent?.tag, parentStart: parent?.openStart,
        });
      }
    }
    i = textEnd;
    if (lt === -1) break;

    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      i = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      i = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<!', i) || text.startsWith('<?', i)) {
      const end = text.indexOf('>', i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }

    const tagEnd = findTagEnd(text, i);
    if (tagEnd === -1) { i++; continue; }
    const tagText = text.slice(i, tagEnd + 1);
    const isClose = /^<\s*\//.test(tagText);
    const nameMatch = tagText.match(/^<\s*\/?\s*([A-Za-z][\w:-]*)/);
    const tagName = nameMatch ? nameMatch[1].toLowerCase() : '';

    if (isClose) {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].tag === tagName) { stack.length = s; break; }
      }
      i = tagEnd + 1;
      continue;
    }

    if (['script', 'style', 'pre', 'code', 'kbd', 'samp'].includes(tagName)) {
      const close = lower.indexOf(`</${tagName}`, tagEnd + 1);
      const contentEnd = close === -1 ? text.length : close;
      if (tagName === 'script') {
        const content = text.slice(tagEnd + 1, contentEnd);
        if (CJK.test(content)) {
          findings.push(...scanJsText(file, content, ignore, lineAt(text, tagEnd + 1) - 1, 'inline-js')
            .map((finding) => ({ ...finding, baseOffset: tagEnd + 1 })));
        }
      }
      const after = close === -1 ? text.length : lower.indexOf('>', close) + 1 || text.length;
      i = after;
      continue;
    }

    const attrs = parseAttrs(tagText);
    for (const attr of ATTRIBUTES) {
      const value = attrs[attr];
      if (!value || !CJK.test(value)) continue;
      if (`data-i18n-${attr}` in attrs) continue;
      if (value.length > 200 || isCodeLike(value)) continue;
      if (ignore.matchesString(value)) continue;
      findings.push({
        file, line: lineAt(text, i), kind: 'html-attr', key: value, raw: value, attr,
        tagStart: i, tagEnd: tagEnd + 1,
      });
    }

    const selfClosing = /\/\s*>$/.test(tagText);
    const i18n = inheritedI18n() || 'data-i18n' in attrs;
    if (!selfClosing && !VOID_TAGS.has(tagName)) stack.push({ tag: tagName, i18n, openStart: i });
    i = tagEnd + 1;
  }
  return findings;
}

/* ------------------------------------------------------------------ */
/* Catalog checks                                                      */
/* ------------------------------------------------------------------ */

function checkCatalog(zh, en, used) {
  const issues = [];
  const usedKeys = [...used];
  const missingInZh = usedKeys.filter((k) => !(k in zh));
  const missingInEn = usedKeys.filter((k) => !(k in en));
  const extraInEn = Object.keys(en).filter((k) => !(k in zh));
  const untranslated = usedKeys.filter((k) => CJK.test(k) && (!(k in en) || en[k] === k));
  // Stale catalog entries (not referenced by source) are reported separately;
  // only keys that will actually render can make the check fail.
  const malformed = usedKeys.filter((k) => (
    k.length > 300 || /=>|function\s*\(|const\s+\w+\s*=|console\.|process\.exit/.test(k)
  ));
  const empty = usedKeys.filter((k) => typeof en[k] === 'string' && en[k].trim() === '' && k.trim() !== '');
  if (missingInZh.length) issues.push({ id: 'missing-in-zh', count: missingInZh.length, sample: missingInZh.slice(0, 10) });
  if (missingInEn.length) issues.push({ id: 'missing-in-en', count: missingInEn.length, sample: missingInEn.slice(0, 10) });
  if (extraInEn.length) issues.push({ id: 'extra-in-en', count: extraInEn.length, sample: extraInEn.slice(0, 10) });
  if (untranslated.length) issues.push({ id: 'untranslated', count: untranslated.length, sample: untranslated.slice(0, 10) });
  if (malformed.length) issues.push({ id: 'malformed', count: malformed.length, sample: malformed.slice(0, 10) });
  if (empty.length) issues.push({ id: 'empty-translation', count: empty.length, sample: empty.slice(0, 10) });
  return { issues, missingInZh, missingInEn, extraInEn, untranslated, malformed, empty };
}

/** Collect keys that are already wired in source (data-i18n* and t('...')). */
function collectUsedKeys(htmlFiles, jsFiles) {
  const used = new Set();
  for (const file of htmlFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/data-i18n(?:-[\w-]+)?\s*=\s*"([^"]*)"/g)) {
      if (m[1].trim()) used.add(m[1]);
    }
  }
  for (const file of jsFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:\b(?:t|tr|translate)|I18N\??\.t|window\.I18N\??\.t|window\.t|AdminLibraryText|window\.AdminLibraryText)\s*\(\s*(['"`])((?:\\.|(?!\1).)*?)\1/g)) {
      const key = unescapeBody(m[2]);
      if (key.trim()) used.add(key);
    }
  }
  return used;
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

function main() {
  const ignore = loadIgnore();
  const htmlFiles = walk(PAGES_DIR, (f) => f.endsWith('.html') && !f.endsWith('.bak'))
    .filter((f) => !ignore.matchesFile(f));
  const jsFiles = walk(JS_DIR, (f) => f.endsWith('.js') && !f.endsWith('.bak'))
    .filter((f) => !ignore.matchesFile(f));

  const findings = [];
  for (const file of htmlFiles) findings.push(...scanHtmlFile(file, ignore));
  for (const file of jsFiles) findings.push(...scanJsText(file, fs.readFileSync(file, 'utf8'), ignore));

  const substantive = findings.filter((f) => f.kind !== 'skip' && f.kind !== 'console');
  const actionable = findings.filter((f) => ['html-text', 'html-attr', 'js', 'inline-js'].includes(f.kind));
  const manual = findings.filter((f) => f.kind === 'template');

  const zh = loadJson(path.join(LANG_DIR, 'zh.json'), {});
  const en = loadJson(path.join(LANG_DIR, 'en.json'), {});
  const used = collectUsedKeys(htmlFiles, jsFiles);
  const catalog = checkCatalog(zh, en, used);
  const unused = Object.keys(zh).filter((k) => !used.has(k));

  if (has('--write')) {
    let added = 0;
    // Every key referenced by markup or JS is a candidate, including ones the
    // extractor already saw wrapped in a previous run.
    for (const key of used) {
      if (!key) continue;
      if (!(key in zh)) {
        zh[key] = key;
        if (CJK.test(key)) added++;
      }
      // Placeholder keeps the Chinese source so a missing translation degrades
      // to the original text instead of rendering an empty string.
      if (!(key in en)) en[key] = key;
    }
    // Keep existing en-only keys: the catalog is keyed by Chinese source, and a
    // key may already be referenced by markup the extractor has not seen yet.
    fs.writeFileSync(path.join(LANG_DIR, 'zh.json'), JSON.stringify(zh, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(LANG_DIR, 'en.json'), JSON.stringify(en, null, 2) + '\n', 'utf8');
    if (!has('--quiet')) console.log(`wrote catalogs: +${added} keys (zh=${Object.keys(zh).length}, en=${Object.keys(en).length})`);
  }

  const result = {
    scanned: { html: htmlFiles.length, js: jsFiles.length },
    catalogs: { zh: Object.keys(zh).length, en: Object.keys(en).length },
    gaps: {
      actionable: actionable.length,
      template: manual.length,
      console: findings.filter((f) => f.kind === 'console').length,
      skip: findings.filter((f) => f.kind === 'skip').length,
    },
    byFile: {},
    catalog: catalog.issues,
    unusedKeys: unused.length,
    findings: substantive,
  };
  for (const f of substantive) {
    const key = rel(f.file);
    result.byFile[key] = (result.byFile[key] || 0) + 1;
  }

  if (has('--json')) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    const lines = [];
    lines.push('CrewRouter i18n scan');
    lines.push(`  sources: ${htmlFiles.length} html, ${jsFiles.length} js`);
    lines.push(`  catalogs: zh=${Object.keys(zh).length}, en=${Object.keys(en).length}`);
    lines.push(`  gaps: ${actionable.length} actionable, ${manual.length} template, ${findings.filter((f) => f.kind === 'console').length} console, ${findings.filter((f) => f.kind === 'skip').length} skipped`);
    if (catalog.issues.length) {
      lines.push('  catalog issues:');
      for (const issue of catalog.issues) {
        lines.push(`    ${issue.id}: ${issue.count}  e.g. ${issue.sample.map((s) => JSON.stringify(s.slice(0, 48))).join(', ')}`);
      }
    } else {
      lines.push('  catalog issues: none');
    }
    lines.push(`  unused catalog keys: ${unused.length}`);
    const files = Object.entries(result.byFile).sort((a, b) => b[1] - a[1]);
    if (files.length) {
      lines.push('  gaps by file:');
      for (const [file, count] of files) lines.push(`    ${count.toString().padStart(4)}  ${file}`);
    }
    const sample = has('--verbose') ? substantive : substantive.slice(0, 40);
    if (sample.length) {
      lines.push('  findings:');
      for (const f of sample) {
        lines.push(`    ${rel(f.file)}:${f.line} [${f.kind}${f.attr ? ':' + f.attr : ''}] ${JSON.stringify(f.key.slice(0, 70))}`);
      }
      if (!has('--verbose') && substantive.length > sample.length) {
        lines.push(`    … ${substantive.length - sample.length} more (use --verbose)`);
      }
    }
    process.stdout.write(lines.join('\n') + '\n');
  }

  if (has('--check')) {
    // Stale/unused entries and intentionally-empty measure words are reported
    // for cleanup but do not block: they do not leak untranslated UI text.
    const blocking = new Set(['missing-in-zh', 'missing-in-en', 'untranslated', 'malformed']);
    const catalogBroken = catalog.issues.some((issue) => blocking.has(issue.id));
    if (actionable.length || manual.length || catalogBroken) process.exitCode = 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();

export {
  ROOT, PAGES_DIR, JS_DIR, LANG_DIR, IGNORE_PATH, CJK,
  rel, walk, loadIgnore, loadJson, scanHtmlFile, scanJsText, normalizedText, htmlFragments, findTagEnd, parseJs,
};