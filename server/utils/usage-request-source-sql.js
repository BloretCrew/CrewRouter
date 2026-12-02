'use strict';

function normalizedUsageSourceSql(column) {
  return `COALESCE(NULLIF(${column}, ''), 'unknown')`;
}

function usageSourceFilterSql(column, source, position) {
  const value = source === 'unknown' ? normalizedUsageSourceSql(column) : column;
  return `${value} = $${position}`;
}

module.exports = { normalizedUsageSourceSql, usageSourceFilterSql };
