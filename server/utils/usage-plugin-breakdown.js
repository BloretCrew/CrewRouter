'use strict';

async function readUsagePluginBreakdown(db, where, params) {
  const { rows } = await db.query(`
    SELECT plugin.plugin_dim, COUNT(*) AS requests, SUM(u.tokens_used) AS tokens, SUM(u.cost) AS cost
    FROM usage_records u
    CROSS JOIN LATERAL jsonb_object_keys(
      CASE WHEN jsonb_typeof(u.plugin_meta) = 'object' THEN u.plugin_meta END
    ) AS plugin(plugin_dim)
    ${where}
      AND u.plugin_meta IS NOT NULL
    GROUP BY plugin.plugin_dim
    ORDER BY requests DESC, plugin.plugin_dim ASC
    LIMIT 50
  `, params);
  return rows;
}

module.exports = { readUsagePluginBreakdown };
