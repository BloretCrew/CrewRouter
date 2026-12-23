'use strict';

const fs = require('fs');
const path = require('path');

function loadSharedRules() {
  const candidates = [
    path.join(__dirname, '../../public/js/model-series-rules.js'),
    path.join(__dirname, '../public/js/model-series-rules.js'),
    path.join(__dirname, 'public/js/model-series-rules.js'),
    path.join(process.cwd(), 'public/js/model-series-rules.js')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return require(candidate);
  }
  throw new Error('缺少模型系列规则模块 public/js/model-series-rules.js');
}

const rules = loadSharedRules();
const {
  GENERIC_SERIES_ICON_URL,
  DEFAULT_SERIES_ICON_INDEX,
  resolveCanonicalSeriesKey,
  detectSeriesKey,
  buildSeriesIndex,
  mergeSeriesIndexes,
  resolveSeriesIndex,
  resolveModelSeriesIcon
} = rules;

async function resolveCanonicalSeriesNames(db) {
  const result = await db.query('SELECT name FROM series');
  const namesByKey = new Map();
  for (const row of result.rows || []) {
    const name = String(row?.name ?? '').trim();
    const key = resolveCanonicalSeriesKey(name);
    if (name && key && !namesByKey.has(key)) namesByKey.set(key, name);
  }
  return namesByKey;
}

async function fillMissingModelSeries(db, models, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return 0;
  const pending = models.filter(model => !String(model?.series ?? '').trim());
  if (pending.length === 0) return 0;
  const inTransaction = options.inTransaction === true;
  const savepoint = 'model_series_fill';
  let savepointStarted = false;
  let namesByKey;
  try {
    if (inTransaction) {
      await db.query(`SAVEPOINT ${savepoint}`);
      savepointStarted = true;
    }
    namesByKey = await resolveCanonicalSeriesNames(db);
  } catch (_) {
    if (savepointStarted) {
      await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {});
      await db.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => {});
    }
    return 0;
  }
  let changed = 0;
  for (const model of pending) {
    const key = detectSeriesKey(model);
    const name = key ? namesByKey.get(key) : '';
    if (!name) continue;
    try {
      const result = await db.query(
        'UPDATE models SET series = $1 WHERE id = $2 AND COALESCE(series, \'\') = \'\'',
        [name, model.id]
      );
      if (result && result.rowCount === 0) continue;
    } catch (error) {
      const message = String(error?.message || '');
      if (inTransaction) {
        await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {});
        await db.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => {});
        savepointStarted = false;
      }
      if (/column .*series|relation .*models.*does not exist|syntax/i.test(message)) return changed;
      throw error;
    }
    model.series = name;
    changed++;
  }
  if (savepointStarted) {
    await db.query(`RELEASE SAVEPOINT ${savepoint}`);
  }
  return changed;
}

async function runOptionalRead(db, run, inTransaction) {
  if (!inTransaction) {
    try { await run(); } catch (_) {}
    return;
  }
  const savepoint = 'model_series_icon_read';
  await db.query(`SAVEPOINT ${savepoint}`);
  try {
    await run();
    await db.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (_) {
    await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.query(`RELEASE SAVEPOINT ${savepoint}`);
  }
}

function attachModelSeriesIconsInMemory(models, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return models;
  const providedIndex = resolveSeriesIndex(options.seriesIndex ?? options.seriesRows);
  const seriesIndex = providedIndex
    ? mergeSeriesIndexes(DEFAULT_SERIES_ICON_INDEX, providedIndex)
    : DEFAULT_SERIES_ICON_INDEX;
  for (const model of models) {
    if (!model || typeof model !== 'object') continue;
    model.series_icon_url = resolveModelSeriesIcon(model, { ...options, seriesIndex });
  }
  return models;
}

function attachModelSeriesIcons(db, models, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return Promise.resolve(models);
  let index = DEFAULT_SERIES_ICON_INDEX;
  return runOptionalRead(db, async () => {
    const result = await db.query('SELECT name, icon_url FROM series');
    index = mergeSeriesIndexes(DEFAULT_SERIES_ICON_INDEX, buildSeriesIndex(result.rows || []));
  }, options.inTransaction).then(() => {
    return attachModelSeriesIconsInMemory(models, { ...options, seriesIndex: index });
  });
}

async function attachModelSeriesIconMap(db, models, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return {};
  const entries = models
    .filter(model => model && typeof model === 'object' && model.id != null)
    .map(model => ({
      id: String(model.id),
      model_id: model.model_id,
      upstream_model_id: model.upstream_model_id || model.id,
      name: model.name,
      model_name: model.model_name,
      alias: model.alias,
      model_alias: model.model_alias,
      series: model.series,
      model_series: model.model_series,
      provider: model.provider,
      provider_name: model.provider_name,
      provider_base_url: model.provider_base_url,
      base_url: model.base_url,
      icon_url: model.icon_url,
      series_icon_url: model.series_icon_url
    }));
  if (entries.length === 0) return {};
  await attachModelSeriesIcons(db, entries, options);
  return Object.fromEntries(entries.map(model => [model.id, model.series_icon_url]));
}

module.exports = {
  ...rules,
  attachModelSeriesIcons,
  attachModelSeriesIconsInMemory,
  attachModelSeriesIconMap,
  fillMissingModelSeries
};
