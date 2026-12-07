#!/usr/bin/env node
/**
 * Apply CrewRouter i18n wiring reported by scripts/i18n-scan.mjs.
 *
 * HTML: wraps CJK text nodes in <span data-i18n="..."> and adds matching
 * data-i18n-placeholder/title/aria-label/alt/label attributes.
 *
 * JS: wraps plain CJK string literals with t(), rewrites HTML string literals
 * into template literals with `${t('...')}` fragments, and rewrites static
 * template-literal text. Comparison operands, switch cases, selectors, URLs,
 * copied code and i18n-attribute values are left untouched by the scanner.
 *
 * Every modified JS file is verified with `node --check`; on failure the file is
 * restored and reported. Inline page scripts are re-parsed with acorn.
 *
 * Usage:
 *   node scripts/i18n-wrap.mjs --html
 *   node scripts/i18n-wrap.mjs --js
 *   node scripts/i18n-wrap.mjs --all --dry
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  PAGES_DIR, JS_DIR, CJK, rel, walk, loadIgnore, scanHtmlFile, scanJsText,
  findTagEnd, parseJs,
} from './i18n-scan.mjs';

const rawArgs = process.argv.slice(2);
const argv = new Set(rawArgs.filter((a) => a.startsWith('--')));
const has = (flag) => argv.has(flag);
const onlyIndex = rawArgs.indexOf('--only');
const only = onlyIndex >= 0 ? rawArgs[onlyIndex + 1] : null;
const dryRun = has('--dry');
const selected = (file) => !only || rel(file).includes(only);

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeSingle(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n');
}

function escapeTemplate(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .replace(/\r\n/g, '\\n')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

function splitWhitespace(value) {
  const match = String(value).match(/^(\s*)([\s\S]*?)(\s*)$/);
  return { lead: match ? match[1] : '', core: match ? match[2] : String(value), trail: match ? match[3] : '' };
}

function applyEdits(text, edits) {
  const list = edits
    .map((edit) => (edit.replaceStart != null
      ? { start: edit.replaceStart, end: edit.replaceEnd, text: edit.text }
      : { start: edit.pos, end: edit.pos, text: edit.text }))
    .sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  for (const edit of list) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

/* ------------------------------------------------------------------ */
/* HTML                                                                */
/* ------------------------------------------------------------------ */

function tagInsertPosition(text, tagStart) {
  const tagEnd = findTagEnd(text, tagStart);
  const tagText = text.slice(tagStart, tagEnd + 1);
  const selfClosing = /\/\s*>$/.test(tagText);
  return tagStart + (selfClosing ? tagText.lastIndexOf('/') : tagText.lastIndexOf('>'));
}

function wrapHtmlFile(file, ignore, findings) {
  const text = fs.readFileSync(file, 'utf8');
  const edits = [];
  for (const finding of findings) {
    if (finding.kind === 'html-attr') {
      const pos = tagInsertPosition(text, finding.tagStart);
      edits.push({ pos, text: ` data-i18n-${finding.attr}="${escapeAttr(finding.key)}"` });
      continue;
    }
    if (finding.kind !== 'html-text') continue;
    const raw = text.slice(finding.start, finding.end);
    const { lead, core, trail } = splitWhitespace(raw);
    if (!CJK.test(core)) continue;
    const start = finding.start + lead.length;
    const end = finding.end - trail.length;
    if (['title', 'option', 'textarea'].includes(finding.parent) && Number.isInteger(finding.parentStart)) {
      const pos = tagInsertPosition(text, finding.parentStart);
      edits.push({ pos, text: ` data-i18n="${escapeAttr(finding.key)}"` });
    } else {
      edits.push({ pos: start, text: `<span data-i18n="${escapeAttr(finding.key)}">`, order: 1 });
      edits.push({ pos: end, text: '</span>', order: 0 });
    }
  }
  if (!edits.length) return 0;
  const next = applyEdits(text, edits);
  if (!dryRun) fs.writeFileSync(file, next, 'utf8');
  return edits.filter((edit) => edit.text.includes('data-i18n')).length;
}

/* ------------------------------------------------------------------ */
/* JS                                                                  */
/* ------------------------------------------------------------------ */

/** Translate CJK values of attributes inside a markup fragment. */
function translateCjkAttributes(part) {
  return part.replace(/([\w-]+)="([^"]*)"/g, (match, attr, value) => {
    if (/^data-i18n/.test(attr)) return match;
    if (!CJK.test(value)) return match;
    return `${attr}="\${t('${escapeSingle(value)}')}"`;
  });
}

/** Replace CJK text nodes and attribute values inside an HTML string. */
function translateMarkup(source) {
  return source
    .split(/(<[^>]*>)/)
    .map((part) => {
      if (part.startsWith('<')) return translateCjkAttributes(part);
      if (!CJK.test(part)) return part;
      // A quasi can begin after an interpolation that sits inside a tag or an
      // attribute, and can end inside a tag opened in the next quasi. Only the
      // segment between the last '>' and the next '<' is rendered text.
      const lastGt = part.lastIndexOf('>');
      const before = lastGt >= 0 ? translateCjkAttributes(part.slice(0, lastGt + 1)) : '';
      const textStart = lastGt + 1;
      const nextLt = part.indexOf('<', textStart);
      const textEnd = nextLt === -1 ? part.length : nextLt;
      const text = part.slice(textStart, textEnd);
      const after = translateCjkAttributes(part.slice(textEnd));
      const { lead, core, trail } = splitWhitespace(text);
      if (!CJK.test(core)) return before + text + after;
      // A label can be followed by literal JSON/JS data in the same text node.
      let body = core;
      let dataTail = '';
      const dataAt = body.search(/[{[]\s*["']/);
      if (dataAt > 0) {
        dataTail = body.slice(dataAt);
        body = body.slice(0, dataAt).replace(/\s+$/, '');
      }
      if (!CJK.test(body)) return before + text + after;
      return before + lead + `\${t('${escapeSingle(body)}')}` + dataTail + trail + after;
    })
    .join('');
}

function groupByNode(findings) {
  const groups = new Map();
  for (const finding of findings) {
    if (!['js', 'inline-js', 'template'].includes(finding.kind)) continue;
    const key = finding.quasiStart != null
      ? `q:${finding.baseOffset || 0}:${finding.quasiStart}:${finding.quasiEnd}`
      : `l:${finding.baseOffset || 0}:${finding.start}:${finding.end}`;
    if (!groups.has(key)) groups.set(key, { template: finding.quasiStart != null, findings: [] });
    groups.get(key).findings.push(finding);
  }
  return groups;
}

function buildJsEdits(code, findings) {
  const edits = [];
  for (const group of groupByNode(findings).values()) {
    const finding = group.findings[0];
    const keys = [...new Set(group.findings.map((item) => item.key))];
    if (group.template) {
      const start = finding.quasiStart;
      const end = finding.quasiEnd;
      const source = code.slice(start, end);
      if (finding.hasMarkup) {
        edits.push({ replaceStart: start, replaceEnd: end, text: translateMarkup(source) });
      } else {
        const { lead, trail } = splitWhitespace(source);
        edits.push({ replaceStart: start, replaceEnd: end, text: `${lead}\${t('${escapeSingle(keys[0])}')}${trail}` });
      }
      continue;
    }

    const start = finding.start;
    const end = finding.end;
    if (!finding.hasMarkup) {
      edits.push({ pos: start, text: 't(', order: 1 });
      edits.push({ pos: end, text: ')', order: 0 });
      continue;
    }

    const value = escapeTemplate(finding.raw);
    edits.push({ replaceStart: start, replaceEnd: end, text: '`' + translateMarkup(value) + '`' });
  }
  return edits;
}

function checkJs(file, original) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    return true;
  } catch (e) {
    const failPath = path.join('/tmp', `i18n-fail-${path.basename(file)}`);
    fs.writeFileSync(failPath, fs.readFileSync(file, 'utf8'), 'utf8');
    fs.writeFileSync(file, original, 'utf8');
    console.error(`  ! syntax check failed, restored ${rel(file)} (see ${failPath})`);
    return false;
  }
}

function wrapJsFile(file, findings) {
  const original = fs.readFileSync(file, 'utf8');
  const edits = buildJsEdits(original, findings);
  if (!edits.length) return 0;
  const next = applyEdits(original, edits);
  if (dryRun) return edits.filter((edit) => edit.text.startsWith('t(') || edit.text.startsWith('`') || edit.text.includes("${t(")).length;
  fs.writeFileSync(file, next, 'utf8');
  return checkJs(file, original) ? edits.length : 0;
}

function wrapInlineScripts(file, ignore, findings) {
  const text = fs.readFileSync(file, 'utf8');
  const edits = [];
  for (const group of groupByNode(findings).values()) {
    const finding = group.findings[0];
    if (finding.kind !== 'inline-js') continue;
    const base = finding.baseOffset || 0;
    const key = group.findings[0].quasiStart != null
      ? `q:${finding.quasiStart}:${finding.quasiEnd}`
      : `l:${finding.start}:${finding.end}`;
    void key;
    // Reuse the same node-relative edits, shifted into file coordinates.
    const relative = buildJsEdits(text.slice(base), group.findings);
    for (const edit of relative) {
      if (edit.replaceStart != null) {
        edits.push({ ...edit, replaceStart: base + edit.replaceStart, replaceEnd: base + edit.replaceEnd });
      } else {
        edits.push({ ...edit, pos: base + edit.pos });
      }
    }
  }
  if (!edits.length) return 0;
  const next = applyEdits(text, edits);
  if (dryRun) return edits.length;
  // Verify every inline script still parses.
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let ok = true;
  while ((match = scriptRe.exec(next))) {
    if (!match[1].trim()) continue;
    if (!parseJs(match[1])) { ok = false; break; }
  }
  if (!ok) {
    const failPath = path.join('/tmp', `i18n-fail-inline-${path.basename(file)}`);
    fs.writeFileSync(failPath, next, 'utf8');
    console.error(`  ! inline script check failed, restored ${rel(file)} (see ${failPath})`);
    return 0;
  }
  fs.writeFileSync(file, next, 'utf8');
  return edits.length;
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

function main() {
  const ignore = loadIgnore();
  const htmlFiles = walk(PAGES_DIR, (f) => f.endsWith('.html') && !f.endsWith('.bak')).filter((f) => !ignore.matchesFile(f));
  const jsFiles = walk(JS_DIR, (f) => f.endsWith('.js') && !f.endsWith('.bak')).filter((f) => !ignore.matchesFile(f));
  const doAll = has('--all') || (!has('--html') && !has('--js'));

  let htmlCount = 0;
  let jsCount = 0;

  if (doAll || has('--js')) {
    for (const file of jsFiles) {
      if (!selected(file)) continue;
      const findings = scanJsText(file, fs.readFileSync(file, 'utf8'), ignore);
      const n = wrapJsFile(file, findings);
      if (n) { jsCount += n; console.log(`  js   ${rel(file)}: ${n} edit(s)`); }
    }
    for (const file of htmlFiles) {
      if (!selected(file)) continue;
      const findings = scanHtmlFile(file, ignore);
      const n = wrapInlineScripts(file, ignore, findings);
      if (n) { jsCount += n; console.log(`  js   ${rel(file)} (inline): ${n} edit(s)`); }
    }
  }

  if (doAll || has('--html')) {
    for (const file of htmlFiles) {
      // Re-scan: inline-script edits may have shifted offsets.
      const findings = scanHtmlFile(file, ignore);
      const n = wrapHtmlFile(file, ignore, findings);
      if (n) { htmlCount += n; console.log(`  html ${rel(file)}: ${n} edit(s)`); }
    }
  }

  console.log(`${dryRun ? 'would apply' : 'applied'}: ${htmlCount} html markup edit(s), ${jsCount} js edit(s)`);
}

main();