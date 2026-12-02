'use strict';

const { REQUEST_SOURCES, sourceLabel } = require('./request-source');
const { normalizedUsageSourceSql } = require('./usage-request-source-sql');

const MODEL_GROUP = 0b011;
const PROVIDER_GROUP = 0b101;
const SOURCE_GROUP = 0b110;

async function readUserUsageFilterOptions(db, userId) {
  const [{ rows: usedOptions }, { rows: teams }] = await Promise.all([
    db.query(`
      SELECT used.grouping_mask, used.model_id, used.provider_id, used.request_source,
        COALESCE(models.name, used.model_id, providers.name, used.provider_id) AS name
      FROM (
        SELECT GROUPING(model_id, provider_id, request_source) AS grouping_mask,
          model_id, provider_id, request_source
        FROM (
          SELECT model_id, provider_id, ${normalizedUsageSourceSql('request_source')} AS request_source
          FROM usage_records
          WHERE user_id = $1
        ) detail
        GROUP BY GROUPING SETS ((model_id), (provider_id), (request_source))
      ) used
      LEFT JOIN models ON models.id = used.model_id
      LEFT JOIN providers ON providers.id = used.provider_id
      WHERE COALESCE(used.model_id, used.provider_id, used.request_source) IS NOT NULL
      ORDER BY used.grouping_mask, name, used.request_source, used.model_id, used.provider_id
    `, [userId]),
    db.query(`
      SELECT t.id, t.name
      FROM teams t
      JOIN user_teams ut ON t.id = ut.team_id
      WHERE ut.user_id = $1
      ORDER BY t.name
    `, [userId])
  ]);

  const models = [];
  const providers = [];
  const sourceIds = new Set();
  for (const { grouping_mask, model_id, provider_id, request_source, name } of usedOptions) {
    if (grouping_mask === MODEL_GROUP) models.push({ model_id, name });
    else if (grouping_mask === PROVIDER_GROUP) providers.push({ provider_id, name });
    else if (grouping_mask === SOURCE_GROUP) sourceIds.add(request_source);
  }
  for (const id of Object.values(REQUEST_SOURCES)) sourceIds.add(id);
  const sources = Array.from(sourceIds, id => ({ id, name: sourceLabel(id) }));
  return { sources, models, providers, teams };
}

module.exports = { readUserUsageFilterOptions };
