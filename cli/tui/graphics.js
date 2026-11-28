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

function kpiCard({ label, value, detail = '', borderFg = 'line', valueFg = 'rose', extraLines = [], run = null }) {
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
    titleSpans: [{ text: String(label || ''), fg: 'dim', bold: true }],
    lines,
    ...(run ? { run } : {}),
  };
}

module.exports = { progressSpans, barSpans, sparklineSpans, uptimeSpans, kpiCard };
