'use strict';

const { sessionOrderColumns } = require('../../utils/usage-session-sql');

const orderKey = alias => `(${sessionOrderColumns(alias)})`;

function selectCompressionAnchor(target, sessionFilter) {
  return `SELECT usage.id, usage.created_at FROM usage_records usage
    WHERE ${sessionFilter}
      AND usage.delta_seq IS NOT NULL AND usage.storage_mode IS DISTINCT FROM 'delta'
      AND ${orderKey('usage')} < ${orderKey(target)}
    ORDER BY ${sessionOrderColumns('usage', true)} LIMIT 1`;
}

module.exports = { orderKey, selectCompressionAnchor };
