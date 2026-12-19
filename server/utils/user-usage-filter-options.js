'use strict';

const { REQUEST_SOURCES, sourceLabel } = require('./request-source');
const { normalizedUsageSourceSql } = require('./usage-request-source-sql');
const { attachModelSeriesIcons } = require('./model-series');

const MODEL_GROUP = 0b011;
const PROVIDER_GROUP = 0b101;
const SOURCE_GROUP = 0b110;

async function readUserUsageFilterOptions(db, userId) {
  const [{ rows: usedOptions }, { rows: teams }] = await Promise.all([
    db.query(`
      SELECT used.grouping_mask, used.model_id, used.provider_id, used.request_source,
        COALESCE(models.name, used.model_id, providers.name, used.provider_id) AS name,
        models.series, models.icon_url, series.icon_url AS series_icon_url,
        models.upstream_model_id, models.alias,
        COALESCE(model_providers.name, providers.name) AS provider_name,
        COALESCE(model_providers.base_url, providers.base_url) AS provider_base_url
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
      LEFT JOIN series ON LOWER(TRIM(series.name)) = LOWER(TRIM(models.series))
      LEFT JOIN providers ON providers.id = used.provider_id
      LEFT JOIN providers model_providers ON model_providers.id = models.provider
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
  for (const {
    grouping_mask, model_id, provider_id, request_source, name, series, icon_url, series_icon_url,
    upstream_model_id, alias, provider_name, provider_base_url
  } of usedOptions) {
    if (grouping_mask === MODEL_GROUP) {
      const model = { model_id, name };
      if (series) model.series = series;
      if (icon_url) model.icon_url = icon_url;
      if (series_icon_url) model.series_icon_url = series_icon_url;
      if (upstream_model_id) model.upstream_model_id = upstream_model_id;
      if (alias) model.alias = alias;
      if (provider_name) model.provider_name = provider_name;
      if (provider_base_url) model.provider_base_url = provider_base_url;
      models.push(model);
    }
    else if (grouping_mask === PROVIDER_GROUP) providers.push({ provider_id, name });
    else if (grouping_mask === SOURCE_GROUP) sourceIds.add(request_source);
  }
  for (const id of Object.values(REQUEST_SOURCES)) sourceIds.add(id);
  const sources = Array.from(sourceIds, id => ({ id, name: sourceLabel(id) }));
  await attachModelSeriesIcons(db, models);
  return { sources, models, providers, teams };
}

module.exports = { readUserUsageFilterOptions };
