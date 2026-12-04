'use strict';

function timelineTime(value) {
  if (value == null || value === 'Infinity') return Infinity;
  if (value === '-Infinity') return -Infinity;
  return BigInt(value);
}

function sortTimeline(records, usageRows, clientRows) {
  const timestamps = new Map();
  for (const row of usageRows) timestamps.set(row.id, timelineTime(row.timeline_time));
  for (const row of clientRows) timestamps.set(`client-${row.id}`, timelineTime(row.timeline_time));

  // 同一微秒内保留数据库的 ID 顺序，请求记录排在客户端事件前。
  records.sort((left, right) => {
    const leftTime = timestamps.get(left.id);
    const rightTime = timestamps.get(right.id);
    return leftTime < rightTime ? -1 : leftTime > rightTime ? 1 : 0;
  });
}

module.exports = { sortTimeline };
