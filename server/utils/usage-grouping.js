'use strict';

const OVERVIEW_GROUPS = {
  daily: ['day'], source: ['request_source'], daily_source: ['day', 'request_source'],
};
const USER_RANKING_GROUPS = {
  model: ['model_id'], source_model: ['model_id', 'request_source'], api_key: ['api_key_id'],
};

function usageGroupingSql(groups) {
  const entries = Object.entries(groups);
  const columns = [...new Set(entries.flatMap(([, keys]) => keys))];
  const names = entries.map(([name, keys]) => {
    const mask = columns.reduce((mask, column) => (mask << 1) | Number(!keys.includes(column)), 0);
    return `WHEN ${mask} THEN '${name}'`;
  });
  return {
    dimensions: `CASE GROUPING(${columns.join(', ')}) ${names.join(' ')} END AS dimensions`,
    groupBy: `GROUP BY GROUPING SETS (${entries.map(([, keys]) => `(${keys.join(', ')})`).join(', ')})`,
  };
}

module.exports = { OVERVIEW_GROUPS, USER_RANKING_GROUPS, usageGroupingSql };
