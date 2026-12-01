'use strict';

const MAX_TAIL = 256;
const START_TAG = '<system-reminder>';
const END_TAG = '</system-reminder>';
const END_TAG_RE = /<\/system-reminder>/i;
const OLD_END = '\n\n---\n\n';
const OLD_HEADER_RE = /(?:^|\n\n|\r\n\r\n)[ \t]*#\s*User Custom Instructions \(CrewRouter\)[ \t]*\r?\n/i;
const OLD_FULL_RE = /(?:^|\n|\r\n)[ \t]*\[System-injected reference notes[^\n]*\r?\n[ \t]*\r?\n[ \t]*# User Custom Instructions \(CrewRouter\)[ \t]*\r?\n/i;

function partialEnd(text, marker, ignoreCase) {
  const tail = text.slice(-(marker.length - 1));
  const comparable = ignoreCase ? tail.toLowerCase() : tail;
  for (let length = comparable.length; length > 0; length--) {
    const prefix = marker.slice(0, length);
    if (comparable.endsWith(prefix)) return prefix;
  }
  return '';
}

function createStreamScrubber(injectPrompt) {
  if (!injectPrompt) return { feed: text => text, flush: () => '' };
  let pending = '';
  let swallowing = false;
  let newFormat = false;
  let finished = false;

  function findStart(text) {
    // 新格式必须从文本开头或换行后的独立标签开始，避免吞掉同一行内联文本。
    const newMatch = /(?:^|(?:\r\n|\n))[ \t]*<system-reminder>/i.exec(text);
    const oldMatch = OLD_FULL_RE.exec(text) || OLD_HEADER_RE.exec(text);
    if (newMatch && (!oldMatch || newMatch.index <= oldMatch.index)) {
      return { index: newMatch.index, length: newMatch[0].length, newFormat: true };
    }
    if (oldMatch) return { index: oldMatch.index, length: oldMatch[0].length, newFormat: false };
    return null;
  }

  function process(final) {
    let out = '';
    while (pending) {
      if (swallowing) {
        const marker = newFormat ? END_TAG : OLD_END;
        const end = newFormat ? pending.search(END_TAG_RE) : pending.indexOf(marker);
        if (end === -1) {
          pending = final ? '' : partialEnd(pending, marker, newFormat);
          break;
        }
        pending = pending.slice(end + marker.length);
        swallowing = false;
        newFormat = false;
        continue;
      }

      const start = findStart(pending);
      if (start) {
        out += pending.slice(0, start.index);
        if (start.index > 0 && (pending[start.index] === '\n' || pending[start.index] === '\r')) {
          out += pending[start.index] === '\r' && pending[start.index + 1] === '\n' ? '\r\n' : '\n';
        }
        pending = pending.slice(start.index + start.length);
        swallowing = true;
        newFormat = start.newFormat;
        continue;
      }

      if (final) {
        out += pending;
        pending = '';
      } else {
        // 保留可能尚未完整到达的起始标签，尤其是 <system-reminder> 被拆 chunk 时。
        const keep = Math.max(MAX_TAIL, START_TAG.length - 1);
        const safe = Math.max(0, pending.length - keep);
        if (safe) { out += pending.slice(0, safe); pending = pending.slice(safe); }
        break;
      }
    }
    return out;
  }

  return {
    feed(text) { if (finished || typeof text !== 'string' || !text) return text || ''; pending += text; return process(false); },
    flush() { if (finished) return ''; finished = true; return process(true); },
  };
}

module.exports = { createStreamScrubber, MAX_TAIL };
