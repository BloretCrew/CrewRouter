'use strict';

function progressSpans(percent, barWidth = 12, { showPercent = true, invert = false } = {}) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.round(value / 100 * barWidth);
  const barFg = invert
    ? (value >= 80 ? 'sage' : value >= 40 ? 'amber' : 'danger')
    : (value >= 90 ? 'danger' : value >= 70 ? 'amber' : 'sage');
  return [
    { text: '█'.repeat(filled), fg: barFg },
    { text: '░'.repeat(Math.max(0, barWidth - filled)), fg: 'line' },
    ...(showPercent ? [{ text: ` ${Math.round(value)}%`, fg: barFg, bold: true }] : []),
  ];
}

function barSpans(value, max, barWidth = 14, fg = 'rose') {
  const ratio = max > 0 ? Math.max(0, Math.min(1, Number(value || 0) / Number(max))) : 0;
  const filled = Math.round(ratio * barWidth);
  return [
    { text: '█'.repeat(filled), fg },
    { text: '░'.repeat(Math.max(0, barWidth - filled)), fg: 'line' },
  ];
}

function sparklineSpans(values, fg = 'sage') {
  const glyphs = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
  const nums = (Array.isArray(values) ? values : []).map(v => Math.max(0, Number(v) || 0));
  if (!nums.length) return [{ text: '—', fg: 'mute' }];
  const max = Math.max(...nums, 0);
  if (max <= 0) return [{ text: '▁'.repeat(nums.length), fg: 'line' }];
  return nums.map(v => {
    const idx = Math.min(glyphs.length - 1, Math.floor((v / max) * (glyphs.length - 1)));
    return { text: glyphs[idx], fg: v > 0 ? fg : 'line' };
  });
}

function uptimeSpans(summary, slotCount = 24) {
  const n = 96;
  const raw = Array.isArray(summary?.spark) ? summary.spark.slice(-n) : [];
  let slots = raw.length < n ? Array(n - raw.length).fill('none').concat(raw) : raw;
  const group = Math.max(1, Math.floor(slots.length / slotCount));
  if (group > 1) {
    const rank = { none: 0, ok: 1, degraded: 2, outage: 3 };
    const merged = [];
    for (let i = 0; i < slots.length; i += group) {
      const chunk = slots.slice(i, i + group);
      const real = chunk.filter(x => x && x !== 'none');
      merged.push(real.length ? real.reduce((a, b) => ((rank[b] || 0) > (rank[a] || 0) ? b : a)) : 'none');
    }
    slots = merged.slice(-slotCount);
  }
  const colorFor = state => state === 'ok' ? 'sage' : state === 'degraded' ? 'amber' : state === 'outage' ? 'danger' : 'line';
  const pctNum = summary?.uptime_pct == null ? null : Number(summary.uptime_pct);
  const pctText = pctNum == null || !Number.isFinite(pctNum) ? ' —' : ` ${pctNum.toFixed(2)}%`;
  const pctFg = summary?.label === 'Outage' || (pctNum != null && pctNum < 99) ? 'danger' : summary?.label === 'Degraded' ? 'amber' : pctNum != null ? 'sage' : 'mute';
  return [
    ...slots.map(state => ({ text: state === 'none' ? '░' : '▇', fg: colorFor(state) })),
    { text: pctText, fg: pctFg, bold: pctNum != null },
  ];
}

function kpiCard({ label, value, detail = '', borderFg = 'line', valueFg = 'fg', icon = '', badge = '', extraLines = [], run = null }) {
  const iconFg = borderFg === 'line' ? 'rose' : borderFg;
  const titleSpans = [
    ...(icon ? [{ text: `${icon} `, fg: iconFg, bold: true }] : []),
    { text: String(label || ''), fg: 'dim', bold: true },
    ...(badge ? [{ text: `  ${badge}`, fg: 'mute' }] : []),
  ];
  const lines = [
    { spans: [{ text: String(value ?? '—'), fg: valueFg, bold: true }] },
    ...(detail ? [{ spans: [{ text: String(detail), fg: 'mute' }] }] : []),
    ...extraLines,
  ];
  return {
    label,
    value,
    detail,
    borderFg,
    titleSpans,
    lines,
    ...(run ? { run } : {}),
  };
}

function stackedBarSpans(parts, barWidth = 24) {
  const valid = (Array.isArray(parts) ? parts : []).map(item => ({
    value: Math.max(0, Number(item?.value) || 0),
    fg: item?.fg || 'sage',
  }));
  const total = valid.reduce((sum, item) => sum + item.value, 0);
  if (total <= 0) return [{ text: '░'.repeat(barWidth), fg: 'line' }];
  const widths = valid.map(item => Math.floor((item.value / total) * barWidth));
  let used = widths.reduce((sum, w) => sum + w, 0);
  for (let i = 0; i < valid.length; i++) {
    if (valid[i].value > 0 && widths[i] === 0 && used < barWidth) {
      widths[i] = 1;
      used++;
    }
  }
  while (used < barWidth) {
    let best = 0;
    let bestRem = -1;
    for (let i = 0; i < valid.length; i++) {
      const rem = (valid[i].value / total) * barWidth - widths[i];
      if (rem > bestRem) { bestRem = rem; best = i; }
    }
    widths[best]++;
    used++;
  }
  return valid
    .map((item, idx) => ({ text: '█'.repeat(widths[idx]), fg: item.fg }))
    .filter(span => span.text.length > 0);
}

function verticalBarChartRows(items, {
  height = 5,
  valueKey = 'value',
  labelKey = 'label',
  fg = 'rose',
  barWidth = 2,
  gap = 1,
  maxItems = 24,
  formatValue = null,
} = {}) {
  const list = (Array.isArray(items) ? items : []).slice(-maxItems);
  if (!list.length) return [];
  const values = list.map(item => Math.max(0, Number(typeof valueKey === 'function' ? valueKey(item) : item?.[valueKey]) || 0));
  const maxVal = Math.max(...values, 0);
  const fmt = typeof formatValue === 'function'
    ? formatValue
    : v => (v >= 1000000 ? `${(v / 1000000).toFixed(1)}M` : v >= 1000 ? `${(v / 1000).toFixed(1)}K` : Number.isInteger(v) ? String(v) : v.toFixed(1));
  const maxLabel = maxVal > 0 ? fmt(maxVal) : '0';
  const midLabel = maxVal > 0 ? fmt(maxVal / 2) : '';
  const axisW = Math.max(4, maxLabel.length, midLabel.length);
  const padLeft = s => ' '.repeat(Math.max(0, axisW - s.length)) + s;
  const glyphs = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
  const rows = [];
  const midRow = Math.floor(height / 2);

  for (let r = height - 1; r >= 0; r--) {
    const yTick = r === height - 1 ? padLeft(maxLabel) : r === midRow ? padLeft(midLabel) : r === 0 ? padLeft('0') : ' '.repeat(axisW);
    const spans = [{ text: `${yTick} │ `, fg: 'line' }];
    values.forEach((val, idx) => {
      if (idx) spans.push({ text: ' '.repeat(gap), fg: 'fg' });
      const barH = maxVal > 0 ? (val / maxVal) * height : 0;
      if (barH >= r + 1) {
        spans.push({ text: '█'.repeat(barWidth), fg });
      } else if (barH > r) {
        const frac = Math.max(1, Math.min(8, Math.round((barH - r) * 8)));
        spans.push({ text: glyphs[frac].repeat(barWidth), fg });
      } else if (r === 0 && val === 0) {
        spans.push({ text: '▁'.repeat(barWidth), fg: 'line' });
      } else {
        spans.push({ text: ' '.repeat(barWidth), fg: 'fg' });
      }
    });
    rows.push({ label: yTick, hideDetail: true, indent: 2, spans });
  }

  const plotW = list.length * barWidth + Math.max(0, list.length - 1) * gap;
  rows.push({
    label: 'axis',
    hideDetail: true,
    indent: 2,
    spans: [{ text: `${' '.repeat(axisW)} └${'─'.repeat(plotW + 1)}`, fg: 'line' }],
  });

  const firstLbl = String(typeof labelKey === 'function' ? labelKey(list[0]) : list[0]?.[labelKey] || '');
  const midIdx = Math.floor(list.length / 2);
  const midLbl = list.length > 4 ? String(typeof labelKey === 'function' ? labelKey(list[midIdx]) : list[midIdx]?.[labelKey] || '') : '';
  const lastLbl = list.length > 1 ? String(typeof labelKey === 'function' ? labelKey(list[list.length - 1]) : list[list.length - 1]?.[labelKey] || '') : '';
  const axisLine = Array(Math.max(1, plotW + 1)).fill(' ');
  const place = (str, pos) => {
    for (let i = 0; i < str.length && pos + i < axisLine.length; i++) {
      if (pos + i >= 0) axisLine[pos + i] = str[i];
    }
  };
  place(firstLbl, 0);
  if (midLbl && plotW > firstLbl.length + midLbl.length + lastLbl.length + 4) {
    place(midLbl, Math.max(firstLbl.length + 2, Math.floor((plotW - midLbl.length) / 2)));
  }
  if (lastLbl && plotW > firstLbl.length + lastLbl.length + 1) {
    place(lastLbl, Math.max(firstLbl.length + 1, plotW - lastLbl.length));
  }
  rows.push({
    label: `${firstLbl}..${lastLbl}`,
    hideDetail: true,
    indent: 2,
    spans: [{ text: `${' '.repeat(axisW)}  ${axisLine.join('')}`, fg: 'mute' }],
  });

  return rows;
}

module.exports = { progressSpans, barSpans, sparklineSpans, uptimeSpans, kpiCard, stackedBarSpans, verticalBarChartRows };
