'use strict';

const MAX_INLINE_RANGES = 8;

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

function usageDetailDateFilter(params, { start, end, archivedDays, ranges }) {
  const dateRangeSql = (from, to) =>
    `(u.created_at >= $${params.push(from)}::date AND u.created_at < ($${params.push(to)}::date + INTERVAL '1 day'))`;
  if (ranges.length > MAX_INLINE_RANGES) {
    const bounds = dateRangeSql(start, end);
    const dates = archivedDays.map(({ date }) => date);
    return `${bounds} AND u.created_at::date <> ALL($${params.push(dates)}::date[])`;
  }
  return `(${ranges.map(range => dateRangeSql(range.start, range.end)).join(' OR ')})`;
}

module.exports = { remainingUsageRanges, usageDetailDateFilter };
