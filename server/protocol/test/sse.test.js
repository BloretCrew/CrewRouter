'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createSSEParser, createSSEFrameReader, createUpstreamSSEChunkReader, createSSEDataReader, formatSSE } = require('../sse');

test('SSE output preserves metadata, JSON escapes and empty data lines', () => {
  assert.equal(formatSSE({ event: 'delta', data: { text: '第一行\n第二行' }, id: 0, retry: 0 }),
    'event: delta\nid: 0\nretry: 0\ndata: {"text":"第一行\\n第二行"}\n\n');
  assert.equal(formatSSE({ data: '' }), 'data: \n\n');
  assert.equal(formatSSE({ data: '\nline\n' }), 'data: \ndata: line\ndata: \n\n');
  assert.equal(formatSSE({ data: null }), 'data: {}\n\n');
});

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

test('reader distinguishes empty data lines from frames with no data field', () => {
  const parser = createSSEParser();
  const frames = parser.push(': comment\n\ndata\n\ndata:\ndata:  value\ndata:\n\nevent: update\n\ndata: [DONE]\n\n');
  assert.deepEqual(frames.map(({ event, data, done }) => [event, data, done]), [
    ['message', '', false],
    ['message', '\n value\n', false],
    ['update', '', false],
    ['message', '[DONE]', true],
  ]);
});

test('empty lines and CRLF frame lengths are independent of chunk size', () => {
  const wire = 'data: one\r\n\r\ndata: two\r\rdata: three\n\ndata: last';
  for (const size of [1, 2, 3, wire.length]) {
    const parser = createSSEParser({ includeFrameLength: true });
    const frames = [];
    for (let offset = 0; offset < wire.length; offset += size) frames.push(...parser.push(wire.slice(offset, offset + size)));
    frames.push(...parser.end());
    assert.deepEqual(frames.map(({ data, length }) => [data, length]), [
      ['one', 9], ['two', 9], ['three', 11], ['last', 10],
    ], `chunk size ${size}`);
  }
});

test('frame reader stops before processing the remainder of the current chunk', () => {
  const seen = [];
  const reader = createSSEFrameReader(frame => {
    seen.push(frame.data);
    if (frame.done) return false;
  }, { maxFrameLength: 16, onOverflow: () => assert.fail('parsed beyond the final observed frame') });
  reader.push('data: 消息\r\n\r');
  reader.push('\ndata: [DONE]\n\ndata: this frame exceeds the limit');
  reader.push(' and stays ignored\n\n');
  reader.end();
  assert.deepEqual(seen, ['消息', '[DONE]']);
});

test('frame reader applies a tighter budget to later frames in the same chunk', () => {
  const seen = [];
  let overflows = 0;
  const reader = createSSEFrameReader(frame => {
    seen.push(frame.data);
    reader.setMaxFrameLength(12);
  }, { maxFrameLength: 32, onOverflow: () => { overflows++; } });
  reader.push('data: first wide frame\n\ndata: this is too wide');
  assert.equal(overflows, 1);
  reader.push('\r\n\r\ndata: next\n\n');
  reader.end();
  assert.deepEqual(seen, ['first wide frame', 'next']);
});

test('tightening the frame budget clears a partially buffered frame immediately', () => {
  const seen = [];
  let overflows = 0;
  const reader = createSSEFrameReader(frame => { seen.push(frame.data); }, {
    onOverflow: () => { overflows++; },
  });
  reader.push('data: abc\ndata: def');
  reader.setMaxFrameLength(17);
  assert.equal(overflows, 1);
  reader.push('\n\ndata: next');
  reader.end();
  assert.deepEqual(seen, ['next']);
});

test('an unfinished line can arrive in many chunks and is flushed at EOF', () => {
  const parser = createSSEParser();
  const payload = 'a'.repeat(8192);
  for (const character of `data: ${payload}`) assert.equal(parser.push(character).length, 0);
  assert.equal(parser.end()[0].data, payload);
  assert.deepEqual(parser.end(), []);
});

test('bounded framing clears batched fragments on overflow and accepts the next exact-limit line', () => {
  const parser = createSSEParser({ maxFrameLength: 512, includeFrameLength: true });
  for (const fragment of `data: ${'x'.repeat(506)}`) assert.deepEqual(parser.push(fragment), []);
  assert.deepEqual(parser.push('overflow\r'), []);
  assert.deepEqual(parser.push('\n\r'), []);
  const payload = '0123456789'.repeat(50) + '终点测试文本';
  for (const fragment of `\ndata: ${payload}`) assert.deepEqual(parser.push(fragment), []);
  const frames = parser.push('\r\n\n');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].data, payload);
  assert.equal(frames[0].length, 512);
  assert.deepEqual(parser.end(), []);
});

test('byte reader handles split UTF-8 and mixed line breaks without waiting for blank lines', () => {
  const input = Buffer.from('event: delta\r\ndata: 汉字\rdata:next\n: ping\r\ndata:[DONE]');
  const readData = createSSEDataReader();
  const payloads = [];
  for (const byte of input) payloads.push(...readData(Uint8Array.of(byte)));
  assert.deepEqual(payloads, ['汉字', 'next']);
  assert.deepEqual([...readData(undefined, true)], ['[DONE]']);
  assert.deepEqual([...readData(undefined, true)], []);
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

test('bounded parser drops an unfinished line as soon as the frame budget runs out', () => {
  let overflows = 0;
  const parser = createSSEParser({ maxFrameLength: 17, includeFrameLength: true, onOverflow: () => { overflows++; } });
  assert.deepEqual(parser.push('data: abc\r'), []);
  assert.deepEqual(parser.push('\ndata: d'), []);
  assert.equal(overflows, 0);
  assert.deepEqual(parser.push('e'), []);
  assert.equal(overflows, 1);
  for (const chunk of ['f\r', '\ndata: discarded\n', 'event: discarded\r', '\n\r']) {
    assert.deepEqual(parser.push(chunk), []);
    assert.equal(overflows, 1);
  }
  assert.deepEqual(parser.push('\ndata: abc\r\ndata: d\r\n\r\n'), [
    { event: 'message', data: 'abc\nd', id: undefined, retry: undefined, done: false, length: 17 },
  ]);
  assert.deepEqual(parser.end(), []);
});

test('upstream data readers reject oversized lines before a delimiter arrives', () => {
  const readData = createSSEDataReader(undefined, { maxLineLength: 12 });
  assert.deepEqual([...readData(Buffer.from('data: 汉字汉字汉字\n'))], ['汉字汉字汉字']);
  assert.deepEqual([...readData(Buffer.from('data: 123456'))], []);
  assert.throws(() => [...readData(Buffer.from('7'))], { code: 'upstream_sse_frame_too_large' });
});

test('data readers deliver a valid line before inspecting the oversized remainder of its chunk', () => {
  const readChunk = createSSEDataReader(undefined, { maxLineLength: 12 });
  const payloads = readChunk(Buffer.from('data: first\r\ndata: this line is too long'));
  assert.deepEqual(payloads.next(), { value: 'first', done: false });
  assert.throws(() => payloads.next(), { code: 'upstream_sse_frame_too_large' });

  const readUntilCancel = createSSEDataReader(undefined, { maxLineLength: 12 });
  for (const data of readUntilCancel(Buffer.from('data:\ndata: this line is too long'))) {
    assert.equal(data, '');
    break;
  }
  assert.deepEqual([...readUntilCancel(Buffer.from('data: newer\n'))], []);
});

test('upstream event readers reject oversized lines and cumulative frames instead of dropping them', () => {
  const readChunk = createUpstreamSSEChunkReader(undefined, { maxFrameLength: 17 });
  assert.deepEqual([...readChunk(Buffer.from('data: abcdefghijk\n\n'))].map(frame => frame.data), ['abcdefghijk']);
  assert.deepEqual([...readChunk(Buffer.from('data: abc\r'))], []);
  assert.deepEqual([...readChunk(Buffer.from('\ndata: d'))], []);
  assert.throws(() => [...readChunk(Buffer.from('e'))], { code: 'upstream_sse_frame_too_large' });
  const readLine = createUpstreamSSEChunkReader(undefined, { maxFrameLength: 17 });
  assert.deepEqual([...readLine(Buffer.from('data: abcdefghijk'))], []);
  assert.throws(() => [...readLine(Buffer.from('l'))], { code: 'upstream_sse_frame_too_large' });
});

test('opt-in terminal scanning skips the remainder of a chunk without weakening earlier frame limits', () => {
  const makeReader = () => createUpstreamSSEChunkReader(frame => ({ value: frame, stop: frame.done }), { maxFrameLength: 16 });
  const readChunk = makeReader();
  assert.deepEqual([...readChunk(Buffer.from('data: [DONE]\r'))], []);
  assert.equal([...readChunk(Buffer.from(`\n\r\ndata: ${'x'.repeat(20)}`))][0].done, true);
  assert.deepEqual([...readChunk(Buffer.from('data: later\n\n'))], []);
  assert.deepEqual([...readChunk(undefined, true)], []);
  assert.throws(() => [...makeReader()(Buffer.from(`data: ${'x'.repeat(20)}\n\ndata: [DONE]\n\n`))], {
    code: 'upstream_sse_frame_too_large',
  });
});

test('upstream chunk readers decode split bytes, flush at EOF and stop only when requested', () => {
  const readChunk = createUpstreamSSEChunkReader(frame => ({ value: frame.data, stop: frame.data === 'stop' }), { maxFrameLength: 16 });
  const split = Buffer.from('data: 汉');
  assert.deepEqual([...readChunk(split.subarray(0, -1))], []);
  assert.deepEqual([...readChunk(split.subarray(-1))], []);
  assert.deepEqual([...readChunk(undefined, true)], ['汉']);

  const readUntilStop = createUpstreamSSEChunkReader(frame => ({ value: frame.data, stop: frame.data === 'stop' }), { maxFrameLength: 16 });
  assert.deepEqual([...readUntilStop(Buffer.from(`data: first\n\ndata: stop\n\ndata: ${'x'.repeat(20)}`))], ['first', 'stop']);
  assert.deepEqual([...readUntilStop(undefined, true)], []);
});

test('upstream chunk readers yield earlier frames before surfacing the same chunk error', () => {
  const readChunk = createUpstreamSSEChunkReader(undefined, { maxFrameLength: 16 });
  const frames = readChunk(Buffer.from(`data: first\n\ndata: ${'x'.repeat(20)}`));
  assert.equal(frames.next().value.data, 'first');
  assert.throws(() => frames.next(), { code: 'upstream_sse_frame_too_large' });
});

test('upstream readers do not map unread frames when the consumer pauses or stops', () => {
  const mapped = [];
  const readChunk = createUpstreamSSEChunkReader(frame => {
    mapped.push(frame.data);
    return { value: frame.data };
  });
  const frames = readChunk(Buffer.from('data: first\r\n\r\ndata: second\r\n\r\ndata: third\n\n'));
  assert.deepEqual(frames.next(), { value: 'first', done: false });
  assert.deepEqual(mapped, ['first']);
  assert.deepEqual(frames.next(), { value: 'second', done: false });
  frames.return();
  assert.deepEqual(mapped, ['first', 'second']);
  assert.deepEqual([...readChunk(Buffer.from('data: another\n\n'))], []);
});

test('resuming a paused chunk preserves CRLF and UTF-8 across every byte boundary', () => {
  const wire = Buffer.from('data: 第一帧\r\n\r\ndata: 第二帧\r\r\ndata: 第三帧');
  for (let split = 0; split <= wire.length; split++) {
    const readChunk = createUpstreamSSEChunkReader();
    const frames = [...readChunk(wire.subarray(0, split)), ...readChunk(wire.subarray(split)), ...readChunk(undefined, true)];
    assert.deepEqual(frames.map(frame => frame.data), ['第一帧', '第二帧', '第三帧'], `split at ${split}`);
  }
});
