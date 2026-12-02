'use strict';

function offsetDay(date, days) {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
}

function remainingUsageRanges(start, end, archivedDays) {
  const ranges = [];
  let cursor = start;
  for (const { date } of archivedDays) {
    if (date < cursor || date > end) continue;
    if (date > cursor) ranges.push({ start: cursor, end: offsetDay(date, -1) });
    if (date === end) return ranges;
    cursor = offsetDay(date, 1);
  }
  ranges.push({ start: cursor, end });
  return ranges;
}

module.exports = { remainingUsageRanges };
