'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { kpiCard, stackedBarSpans, verticalBarChartRows } = require('../tui/graphics');

test('kpiCard includes icon and badge in titleSpans when provided', () => {
  const card = kpiCard({
    label: '总请求数',
    icon: '⚡',
    badge: '30天',
    value: '1,234',
    detail: '日均 41 次',
    borderFg: 'rose',
    valueFg: 'rose',
  });
  assert.equal(card.titleSpans[0].text, '⚡ ');
  assert.equal(card.titleSpans[0].fg, 'rose');
  assert.equal(card.titleSpans[1].text, '总请求数');
  assert.equal(card.titleSpans[2].text, '  30天');
  assert.equal(card.lines[0].spans[0].text, '1,234');
});

test('stackedBarSpans distributes width proportionally across non-zero segments', () => {
  const spans = stackedBarSpans([
    { value: 50, fg: 'rose' },
    { value: 30, fg: 'sage' },
    { value: 20, fg: 'amber' },
  ], 20);
  const totalLen = spans.reduce((sum, s) => sum + s.text.length, 0);
  assert.equal(totalLen, 20);
  assert.equal(spans[0].fg, 'rose');
  assert.equal(spans[1].fg, 'sage');
  assert.equal(spans[2].fg, 'amber');

  const empty = stackedBarSpans([{ value: 0, fg: 'rose' }], 10);
  assert.equal(empty[0].text, '░'.repeat(10));
  assert.equal(empty[0].fg, 'line');
});

test('verticalBarChartRows renders Y-axis, fractional bars and X-axis tick labels', () => {
  const rows = verticalBarChartRows([
    { date: '12-01', requests: 10 },
    { date: '12-02', requests: 30 },
    { date: '12-03', requests: 50 },
    { date: '12-04', requests: 70 },
    { date: '12-05', requests: 85 },
    { date: '12-06', requests: 100 },
  ], { height: 4, valueKey: 'requests', labelKey: 'date', fg: 'rose' });
  // 4 plot rows + 1 axis line + 1 tick label row = 6 rows
  assert.equal(rows.length, 6);
  assert.match(rows[0].spans[0].text, /100 │/);
  assert.match(rows[4].spans[0].text, /└─+/);
  assert.match(rows[5].spans[0].text, /12-01.*12-06/);
  assert.equal(verticalBarChartRows([]).length, 0);
});
