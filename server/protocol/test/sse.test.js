'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createSSEParser, createSSEDataReader } = require('../sse');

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
