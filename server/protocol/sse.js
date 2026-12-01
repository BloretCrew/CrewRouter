'use strict';

/**
 * Server-Sent Events framing.
 *
 * Dialects differ in what they put on the wire:
 * - Gemini generateContent: `data: {json}` only, no `[DONE]` and no event name.
 * - OpenAI Chat: `data: {json}` + `data: [DONE]`.
 * - Anthropic / Responses / Interactions: `event: name` + `data: {json}`.
 *
 * This module only handles framing; protocol semantics stay in the codecs.
 */

const MAX_UPSTREAM_FRAME_LENGTH = 40 * 1024 * 1024;
const LINE_FRAGMENT_BATCH = 64;

function rejectOversizedFrame() {
  throw Object.assign(new Error('Upstream SSE frame exceeds the length limit'), { code: 'upstream_sse_frame_too_large' });
}

function createSSELineParser(onLine, getLineLimit, onOverflow) {
  let bufferedLength = 0;
  let fragments = [];
  let batches = [];
  let oversized = false;
  let skipLeadingLf = false;
  const lineBreak = /\r\n?|\n/g;

  function fits(length) {
    if (oversized) return false;
    if (bufferedLength + length > getLineLimit()) {
      clearBuffer();
      oversized = true;
      onOverflow?.();
      return false;
    }
    return true;
  }

  function clearBuffer() {
    bufferedLength = 0;
    fragments.length = 0;
    batches.length = 0;
  }

  function append(text, start) {
    const length = text.length - start;
    if (!length || !fits(length)) return;
    bufferedLength += length;
    fragments.push(text.slice(start));
    if (fragments.length === LINE_FRAGMENT_BATCH) {
      batches.push(fragments.join(''));
      fragments.length = 0;
    }
  }

  function emitLine(text = '', start = 0, end = 0) {
    if (!fits(end - start)) {
      oversized = false;
      return onLine(null);
    }
    const tail = text.slice(start, end);
    let line = tail;
    if (bufferedLength) {
      fragments.push(tail);
      if (batches.length) {
        batches.push(fragments.join(''));
        line = batches.join('');
      } else {
        line = fragments.join('');
      }
      clearBuffer();
    }
    oversized = false;
    return onLine(line);
  }

  return {
    checkLimit() {
      if (bufferedLength) fits(0);
    },
    push(text) {
      if (!text) return;
      let start = skipLeadingLf && text[0] === '\n' ? 1 : 0;
      skipLeadingLf = text.endsWith('\r');
      lineBreak.lastIndex = start;
      while (lineBreak.test(text)) {
        const next = lineBreak.lastIndex;
        const crlf = next - start > 1 && text.charCodeAt(next - 1) === 10 && text.charCodeAt(next - 2) === 13;
        if (emitLine(text, start, next - (crlf ? 2 : 1)) === false) return;
        start = next;
      }
      append(text, start);
    },
    end() {
      if (bufferedLength || oversized) emitLine();
      skipLeadingLf = false;
    },
  };
}

function createSSEDataReader(decoder = new TextDecoder(), { maxLineLength = MAX_UPSTREAM_FRAME_LENGTH } = {}) {
  let data = [];
  const lines = createSSELineParser(line => {
    if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }, () => maxLineLength, rejectOversizedFrame);
  const collect = () => {
    const result = data;
    data = [];
    return result;
  };
  return {
    push(chunk) {
      lines.push(decoder.decode(chunk, { stream: true }));
      return collect();
    },
    end() {
      lines.push(decoder.decode());
      lines.end();
      return collect();
    },
  };
}

function createSSEFrameReader(onFrame, { maxFrameLength = Infinity, includeFrameLength = false, onOverflow } = {}) {
  let eventName = '';
  let firstDataLine;
  let dataLines;
  let lastEventId;
  let retry;
  let frameLength = 0;
  let dropping = false;
  let stopped = false;

  function resetFrame() {
    eventName = '';
    firstDataLine = undefined;
    dataLines = undefined;
    retry = undefined;
    // lastEventId follows the SSE spec and persists between frames.
  }

  function flushFrame() {
    const length = frameLength;
    frameLength = 0;
    if (dropping) {
      dropping = false;
      return null;
    }
    if (firstDataLine === undefined && !eventName) return null;
    const data = dataLines ? dataLines.join('\n') : firstDataLine ?? '';
    const frame = {
      event: eventName || 'message',
      data,
      id: lastEventId,
      retry,
      done: data.trim() === '[DONE]'
    };
    if (includeFrameLength) frame.length = length;
    resetFrame();
    return frame;
  }

  function processLine(line) {
    if (line === '') return flushFrame();
    if (line === null || dropping) return null;
    frameLength += line.length + (frameLength ? 1 : 0);
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + (line[colon + 1] === ' ' ? 2 : 1));
    switch (field) {
      case 'event':
        eventName = value;
        break;
      case 'data':
        if (firstDataLine === undefined) firstDataLine = value;
        else (dataLines ||= [firstDataLine]).push(value);
        break;
      case 'id':
        if (!value.includes('\0')) lastEventId = value;
        break;
      case 'retry': {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0) retry = parsed;
        break;
      }
      default:
        // Unknown fields are ignored per the SSE specification.
        break;
    }
    return null;
  }

  function deliver(frame) {
    if (frame && onFrame(frame) === false) {
      stopped = true;
      return false;
    }
  }

  function dropFrame() {
    if (dropping) return;
    dropping = true;
    resetFrame();
    onOverflow?.();
  }

  const lines = createSSELineParser(line => deliver(processLine(line)), () => {
    if (dropping) return 0;
    const separatorLength = frameLength ? 1 : 0;
    return Math.max(0, maxFrameLength - frameLength - separatorLength);
  }, dropFrame);

  return {
    setMaxFrameLength(limit) {
      if (limit === maxFrameLength) return;
      maxFrameLength = limit;
      if (frameLength > limit) dropFrame();
      lines.checkLimit();
    },
    push(chunk) {
      if (!stopped) lines.push(String(chunk ?? ''));
    },
    end() {
      if (stopped) return;
      lines.end();
      deliver(flushFrame());
    },
  };
}

function createSSEParser(options = {}) {
  let frames = [];
  const reader = createSSEFrameReader(frame => {
    frames.push(frame);
  }, options);
  const collect = () => {
    const result = frames;
    frames = [];
    return result;
  };

  return {
    push(chunk) {
      reader.push(chunk);
      return collect();
    },
    end() {
      reader.end();
      return collect();
    }
  };
}

function createUpstreamSSEBatchReader(mapFrame, { maxFrameLength = MAX_UPSTREAM_FRAME_LENGTH } = {}) {
  const decoder = new TextDecoder();
  const values = [];
  const parser = createSSEFrameReader(frame => {
    if (!mapFrame) {
      values.push(frame);
      return;
    }
    const result = mapFrame(frame);
    if (result?.value !== undefined) values.push(result.value);
    if (result?.stop) return false;
  }, { maxFrameLength, onOverflow: rejectOversizedFrame });

  return function* readChunk(chunk, done = false) {
    try {
      try {
        parser.push(done ? decoder.decode() : decoder.decode(chunk, { stream: true }));
        if (done) parser.end();
      } catch (error) {
        yield* values;
        throw error;
      }
      yield* values;
    } finally {
      values.length = 0;
    }
  };
}

function formatSSE({ event, data, id, retry } = {}) {
  let out = '';
  if (event) out += `event: ${event}\n`;
  if (id !== undefined && id !== null && id !== '') out += `id: ${id}\n`;
  if (retry !== undefined && retry !== null) out += `retry: ${retry}\n`;
  const payload = typeof data === 'string' ? data : JSON.stringify(data == null ? {} : data);
  if (!payload.includes('\n')) return `${out}data: ${payload}\n\n`;
  for (const line of payload.split('\n')) out += `data: ${line}\n`;
  return `${out}\n`;
}

function formatDone() {
  return 'data: [DONE]\n\n';
}

module.exports = { createSSEParser, createSSEFrameReader, createUpstreamSSEBatchReader, createSSEDataReader, formatSSE, formatDone };
