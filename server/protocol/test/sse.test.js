'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createSSEParser, createUpstreamSSEParser, createSSEDataReader } = require('../sse');

test('SSE frames are identical across every two-chunk boundary', () => {
  const wire = ': ping\r\nid: packet\rretry: 500\nevent: delta\r\ndata: 第一行\r\ndata: second\n\r\ndata: [DONE]\rdata: tail';
  const expected = [
    { event: 'delta', data: '第一行\nsecond', id: 'packet', retry: 500, done: false },
    { event: 'message', data: '[DONE]\ntail', id: 'packet', retry: undefined, done: false },
  ];
  for (let offset = 0; offset <= wire.length; offset++) {
    const parser = createSSEParser();
    assert.deepEqual([
      ...parser.push(wire.slice(0, offset)), ...parser.push(''), ...parser.push(wire.slice(offset)), ...parser.end(),
    ], expected, `split at ${offset}`);
  }
});

test('split CRLF does not flush a frame before the blank line arrives', () => {
  const parser = createSSEParser();
  assert.deepEqual(parser.push('data:[DONE]\r'), []);
  assert.deepEqual(parser.push(null), []);
  assert.deepEqual(parser.push('\n'), []);
  assert.deepEqual(parser.push('\r'), [{ event: 'message', data: '[DONE]', id: undefined, retry: undefined, done: true }]);
  assert.deepEqual(parser.push('\n'), []);
  assert.deepEqual(parser.end(), []);
});

test('an unfinished line can arrive in many chunks and is flushed at EOF', () => {
  const parser = createSSEParser();
  const payload = 'a'.repeat(8192);
  for (const character of `data: ${payload}`) assert.equal(parser.push(character).length, 0);
  assert.equal(parser.end()[0].data, payload);
  assert.deepEqual(parser.end(), []);
});

test('byte reader handles split UTF-8 and mixed line breaks without waiting for blank lines', () => {
  const input = Buffer.from('event: delta\r\ndata: 汉字\rdata:next\n: ping\r\ndata:[DONE]');
  const dataReader = createSSEDataReader();
  const payloads = [];
  for (const byte of input) payloads.push(...dataReader.push(Uint8Array.of(byte)));
  assert.deepEqual(payloads, ['汉字', 'next']);
  assert.deepEqual(dataReader.end(), ['[DONE]']);
  assert.deepEqual(dataReader.end(), []);
});

test('bounded parser drops oversized lines and cumulative frames without emitting partial data', () => {
  const parser = createSSEParser({ maxFrameLength: 32 });
  assert.deepEqual(parser.push('event: bad\ndata: ' + 'x'.repeat(40)), []);
  assert.deepEqual(parser.push('y\rdata: false-positive\r'), []);
  assert.deepEqual(parser.push('\n\rdata: first-part\ndata: second-part\ndata: last-part\n\n'), []);
  assert.deepEqual(parser.push('data: ' + 'x'.repeat(26) + '\n\n').map(frame => frame.data), ['x'.repeat(26)]);
  assert.deepEqual(parser.push('data: recovered'), []);
  assert.deepEqual(parser.end().map(frame => [frame.event, frame.data]), [['message', 'recovered']]);
});

test('upstream data readers reject oversized lines before a delimiter arrives', () => {
  const reader = createSSEDataReader(undefined, { maxLineLength: 12 });
  assert.deepEqual(reader.push(Buffer.from('data: 汉字汉字汉字\n')), ['汉字汉字汉字']);
  assert.deepEqual(reader.push(Buffer.from('data: 123456')), []);
  assert.throws(() => reader.push(Buffer.from('7')), { code: 'upstream_sse_frame_too_large' });
});

test('upstream event readers reject oversized lines and cumulative frames instead of dropping them', () => {
  const parser = createUpstreamSSEParser({ maxFrameLength: 17 });
  assert.deepEqual(parser.push('data: abcdefghijk\n\n').map(frame => frame.data), ['abcdefghijk']);
  assert.deepEqual(parser.push('data: abc\r'), []);
  assert.throws(() => parser.push('\ndata: def\n'), { code: 'upstream_sse_frame_too_large' });
  const lineParser = createUpstreamSSEParser({ maxFrameLength: 17 });
  assert.deepEqual(lineParser.push('data: abcdefghijk'), []);
  assert.throws(() => lineParser.push('l'), { code: 'upstream_sse_frame_too_large' });
});
