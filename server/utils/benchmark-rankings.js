'use strict';

const SOURCE_ICONS = {
  artificial_analysis: '/icons/artificialanalysis.ico',
  arena: '/icons/Arena.ico'
};

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeText(value, max = 120) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function normalizeSource(value) {
  const source = normalizeText(value, 64).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (source === 'artificial_analysis' || source === 'artificialanalysis' || source === 'aa') return 'artificial_analysis';
  if (source === 'arena' || source === 'lmarena' || source === 'lm_arena') return 'arena';
  return source;
}

function normalizeRanking(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const source = normalizeSource(entry.source);
  const category = normalizeText(entry.category, 100);
  if (!source || !category) return null;
  const rank = finiteNumber(entry.rank);
  const score = finiteNumber(entry.score);
  if (rank === null && score === null) return null;
  const href = normalizeText(entry.url, 500);
  const url = /^https?:\/\//i.test(href) ? href : '';
  return {
    source,
    source_label: normalizeText(entry.source_label, 100) || (source === 'artificial_analysis' ? 'Artificial Analysis' : source === 'arena' ? 'Arena' : source),
    source_icon_url: SOURCE_ICONS[source] || '',
    category,
    score_label: normalizeText(entry.score_label, 80) || '分数',
    score: score === null ? null : Number(score.toFixed(6)),
    rank: rank === null ? null : Math.max(1, Math.round(rank)),
    config: normalizeText(entry.config, 120),
    updated_at: normalizeText(entry.updated_at, 64),
    url
  };
}

function normalizeRankings(value) {
  let list = value;
  if (typeof list === 'string') {
    const text = list.trim();
    if (!text) return [];
    try { list = JSON.parse(text); } catch (_) { return []; }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const entry of list) {
    const normalized = normalizeRanking(entry);
    if (!normalized) continue;
    const key = `${normalized.source}::${normalized.category}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

function normalizeMatchKey(value) {
  return normalizeText(value, 255).toLowerCase()
    .replace(/^[^/]+\//, '')
    .replace(/:(?:free|batch|online)$/i, '')
    .replace(/^~/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function knownModelConfig(value) {
  const text = normalizeText(value, 120).toLowerCase().replace(/[_;]+/g, ' ').trim();
  if (!text) return '';
  if (/^(?:non[ -]?reasoning|nonreasoning)$/.test(text)) return 'Non-reasoning';
  if (/^(?:xhigh|extra high)$/.test(text)) return 'Xhigh';
  if (/^(?:reasoning|thinking)$/.test(text)) return 'Reasoning';
  if (/^(?:low|medium|med|high|max|minimal|persistent)$/.test(text)) {
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  return '';
}

function normalizeModelConfig(value) {
  const primary = normalizeText(value, 120).split(',')[0].trim();
  return knownModelConfig(primary) || primary;
}

function parseConfiguredModelKey(value) {
  const fullKey = normalizeMatchKey(value);
  if (!fullKey) return { baseKey: '', config: '' };
  const match = fullKey.match(/^(.*)-(non-reasoning|nonreasoning|xhigh|reasoning|thinking|minimal|persistent|low|medium|med|high|max)$/i);
  if (!match) return { baseKey: fullKey, config: '' };
  return {
    baseKey: match[1],
    config: knownModelConfig(match[2])
  };
}

function modelMatchVariants(value) {
  const raw = normalizeMatchKey(value);
  if (!raw) return [];
  const parsed = parseConfiguredModelKey(raw);
  const variants = [{ baseKey: parsed.baseKey, config: parsed.config, rawKey: raw }];
  if (!parsed.config) {
    const releaseMatch = raw.match(/^(.+?)-release$/);
    if (releaseMatch) variants.push({ baseKey: releaseMatch[1], config: '', rawKey: raw });
  }
  return variants;
}

function externalRankingKey(entry) {
  const source = normalizeSource(entry.source);
  const category = normalizeText(entry.category, 100);
  const config = normalizeText(entry.config, 120);
  const modelKey = normalizeMatchKey(entry.model_id || entry.model_name)
    || normalizeText(entry.model_id || entry.model_name, 255).toLowerCase();
  return `${source}::${category}::${modelKey}::${config}`;
}

function normalizeExternalRankings(value) {
  let list = value;
  if (typeof list === 'string') {
    const text = list.trim();
    if (!text) return [];
    try { list = JSON.parse(text); } catch (_) { return []; }
  }
  if (!Array.isArray(list)) return [];
  const result = [];
  const seen = new Set();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const source = normalizeSource(entry.source);
    const category = normalizeText(entry.category, 100);
    const modelId = normalizeText(entry.model_id, 255) || normalizeText(entry.model_name, 255);
    const modelName = modelId ? normalizeText(entry.model_name, 255) : '';
    if (!source || !category) continue;
    const key = externalRankingKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    const score = finiteNumber(entry.score);
    const rank = finiteNumber(entry.rank);
    const url = normalizeText(entry.url, 500);
    result.push({
      source,
      source_label: normalizeText(entry.source_label, 100) || (source === 'artificial_analysis' ? 'Artificial Analysis' : source === 'arena' ? 'Arena' : source),
      category,
      score_label: normalizeText(entry.score_label, 80) || '分数',
      score: score === null ? null : Number(score.toFixed(6)),
      rank: rank === null ? null : Math.max(1, Math.round(rank)),
      config: normalizeText(entry.config, 120),
      updated_at: normalizeText(entry.updated_at, 64),
      url: /^https?:\/\//i.test(url) ? url : '',
      model_id: modelId,
      model_name: modelName,
      matched_model_id: normalizeText(entry.matched_model_id || entry.model_id, 255),
      matched_model_name: normalizeText(entry.matched_model_name || entry.model_name, 255)
    });
  }
  return result;
}

function resolveRankingsForModel(model, records = []) {
  if (!model) return [];
  const variants = [
    model.upstream_model_id,
    model.model_id || model.id,
    model.name,
    model.alias
  ].flatMap(modelMatchVariants);
  if (!variants.length) return [];
  const requestedConfigs = new Set(variants.map(item => normalizeModelConfig(item.config)).filter(Boolean));
  const explicitVariant = requestedConfigs.size > 0;
  const result = [];
  const seen = new Set();
  for (const record of records || []) {
    const recordVariants = [record.model_id, record.model_name].flatMap(modelMatchVariants);
    if (!recordVariants.length) continue;
    const matching = variants.some(modelVariant => recordVariants.some(recordVariant => (
      modelVariant.baseKey === recordVariant.baseKey
      && (!modelVariant.config || !recordVariant.config || modelVariant.config === recordVariant.config)
    )));
    if (!matching) continue;
    const recordConfig = normalizeModelConfig(record.config || recordVariants.find(item => item.config)?.config);
    if (explicitVariant && recordConfig && !requestedConfigs.has(recordConfig)) continue;
    const matchPriority = explicitVariant && recordConfig && requestedConfigs.has(recordConfig) ? 2 : 1;
    const key = `${record.source}::${record.category}::${record.model_id || record.model_name}::${record.config || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      source: record.source,
      source_label: record.source_label,
      source_icon_url: SOURCE_ICONS[record.source] || '',
      category: record.category,
      score_label: record.score_label,
      score: record.score,
      rank: record.rank,
      config: recordConfig || record.config,
      updated_at: record.updated_at,
      url: record.url,
      model_id: record.model_id,
      model_name: record.model_name,
      matched_model_id: record.model_id,
      matched_model_name: record.model_name,
      _matchPriority: matchPriority
    });
  }
  return result
    .sort((a, b) => b._matchPriority - a._matchPriority || (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER))
    .map(({ _matchPriority, ...item }) => item);
}

async function runOptionalRankingRead(db, run, inTransaction) {
  if (!inTransaction) {
    try { await run(); } catch (_) {}
    return;
  }
  const savepoint = 'model_benchmark_ranking_read';
  await db.query(`SAVEPOINT ${savepoint}`);
  try {
    await run();
    await db.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (_) {
    await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.query(`RELEASE SAVEPOINT ${savepoint}`);
  }
}

async function attachBenchmarkRankings(db, models, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return models;
  const manualModels = new Set();
  for (const model of models) {
    const rawManual = model.benchmark_rankings;
    const manual = normalizeExternalRankings(rawManual);
    if (manual.length) {
      model.benchmark_rankings = manual.map(entry => ({
        ...entry,
        source_icon_url: SOURCE_ICONS[entry.source] || '',
        model_id: entry.model_id || normalizeText(model.upstream_model_id || model.model_id || model.id, 255),
        model_name: entry.model_name || normalizeText(model.name || model.alias || '', 255)
      }));
      manualModels.add(model);
    }
  }
  const needsExternal = manualModels.size < models.length;
  if (!needsExternal) return models;
  let records = [];
  await runOptionalRankingRead(db, async () => {
    const result = await db.query('SELECT model_id, model_name, source, source_label, category, score_label, score, rank, config, updated_at, url FROM model_benchmark_rankings ORDER BY source, category, rank NULLS LAST');
    records = result.rows || [];
  }, options.inTransaction);
  for (const model of models) {
    if (!manualModels.has(model)) model.benchmark_rankings = resolveRankingsForModel(model, records);
  }
  return models;
}

function rankFromScore(score, scores, descending = true) {
  if (score === null || !Array.isArray(scores)) return null;
  const values = scores.filter(value => finiteNumber(value) !== null);
  const rank = values.filter(value => descending ? Number(value) > score : Number(value) < score).length + 1;
  return rank;
}

function splitModelNameConfig(value) {
  const full = normalizeText(value, 255);
  const match = full.match(/^(.*?)\s*\(([^()]{1,40})\)\s*$/);
  if (!match) return { modelName: full, baseName: full, config: '' };
  return {
    modelName: full,
    baseName: match[1].trim(),
    config: match[2].trim()
  };
}

function parseArtificialAnalysisPayload(payload) {
  const rawRows = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models) ? payload.models
      : Array.isArray(payload) ? payload : [];
  const rowsByModelConfig = new Map();
  for (const item of rawRows) {
    if (!item || typeof item !== 'object') continue;
    const name = normalizeText(item.name || item.slug || item.id, 255);
    if (!name) continue;
    const split = splitModelNameConfig(name);
    const modelId = normalizeText(item.release?.slug || item.slug || item.id || split.baseName, 255);
    const explicitConfig = item.suffix ?? item.evaluations?.reasoning_effort ?? item.config;
    const config = normalizeModelConfig(explicitConfig) || normalizeModelConfig(split.config);
    const modelKey = normalizeMatchKey(modelId || name);
    if (!modelKey) continue;
    const score = finiteNumber(item.intelligenceIndex ?? item.evaluations?.artificial_analysis_intelligence_index);
    const updatedAt = normalizeText(item.updated_at || item.updatedAt || '', 64);
    const candidate = { item, name, split, modelId, modelKey, config, score, updatedAt };
    const rowKey = `${modelKey}::${config.toLowerCase()}`;
    const existing = rowsByModelConfig.get(rowKey);
    if (!existing) {
      rowsByModelConfig.set(rowKey, candidate);
      continue;
    }
    const existingScore = existing.score;
    const existingHasScore = existingScore !== null && Number.isFinite(existingScore);
    const candidateHasScore = score !== null && Number.isFinite(score);
    if ((!existingHasScore && candidateHasScore) || (existingHasScore && candidateHasScore && score > existingScore)) {
      rowsByModelConfig.set(rowKey, candidate);
    }
  }
  const rows = [...rowsByModelConfig.values()];
  const scores = rows.map(row => row.score);
  const updatedAt = new Date().toISOString().slice(0, 10);
  const result = [];
  rows.forEach(row => {
    const { item, name, split, modelId, score, config, updatedAt: rowUpdatedAt } = row;
    if (score === null) return;
    result.push({
      model_id: modelId,
      model_name: name,
      source: 'artificial_analysis',
      source_label: 'Artificial Analysis',
      category: 'Intelligence Index',
      score_label: '分数',
      score: Number(score.toFixed(6)),
      rank: rankFromScore(score, scores, true),
      config,
      updated_at: rowUpdatedAt || updatedAt,
      url: 'https://artificialanalysis.ai/leaderboards/models'
    });
  });
  return result;
}

function parseArenaPayload(payload, { config = 'webdev', categoryLabel = 'AI WebDev' } = {}) {
  const rows = Array.isArray(payload?.rows)
    ? payload.rows.map(row => row?.row || row)
    : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const result = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const split = splitModelNameConfig(row.model_name || row.name);
    if (!split.baseName) continue;
    const score = finiteNumber(row.rating ?? row.score);
    const rank = finiteNumber(row.rank);
    if (score === null && rank === null) continue;
    const normalizedCategory = normalizeText(row.category, 100) || 'overall';
    const category = categoryLabel || `${config} · ${normalizedCategory}`;
    const key = `${normalizeMatchKey(split.baseName)}::${split.config}::${category}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      model_id: split.baseName,
      model_name: split.modelName,
      source: 'arena',
      source_label: 'Arena',
      category,
      score_label: '分数',
      score: score === null ? null : Number(score.toFixed(6)),
      rank: rank === null ? null : Math.max(1, Math.round(rank)),
      config: split.config,
      updated_at: normalizeText(row.leaderboard_publish_date || row.updated_at || '', 64),
      url: `https://lmarena.ai/leaderboard/${encodeURIComponent(config)}`
    });
  }
  return result;
}

async function upsertExternalRankings(client, records) {
  const groups = new Map();
  const modelsByGroup = new Map();
  for (const record of normalizeExternalRankings(records)) {
    const groupKey = `${record.source}::${record.category}`;
    if (!groups.has(groupKey)) groups.set(groupKey, { source: record.source, category: record.category, records: [] });
    if (!modelsByGroup.has(groupKey)) modelsByGroup.set(groupKey, new Set());
    if (record.model_id) modelsByGroup.get(groupKey).add(record.model_id);
    groups.get(groupKey).records.push(record);
  }
  let inserted = 0;
  for (const [groupKey, group] of groups) {
    if (!group.records.length) continue;
    const modelIds = [...(modelsByGroup.get(groupKey) || [])];
    if (modelIds.length) {
      await client.query(
        'DELETE FROM model_benchmark_rankings WHERE source = $1 AND category = $2 AND model_id = ANY($3::text[])',
        [group.source, group.category, modelIds]
      );
    }
    for (const record of group.records) {
      const result = await client.query(
        `INSERT INTO model_benchmark_rankings
          (model_id, model_name, source, source_label, category, score_label, score, rank, config, updated_at, url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (source, category, model_id, config) DO UPDATE SET
           model_name = EXCLUDED.model_name,
           source_label = EXCLUDED.source_label,
           score_label = EXCLUDED.score_label,
           score = EXCLUDED.score,
           rank = EXCLUDED.rank,
           updated_at = EXCLUDED.updated_at,
           url = EXCLUDED.url`,
        [record.model_id, record.model_name, record.source, record.source_label, record.category,
          record.score_label, record.score, record.rank, record.config, record.updated_at, record.url]
      );
      inserted += result.rowCount || 0;
    }
  }
  return inserted;
}

module.exports = {
  SOURCE_ICONS,
  normalizeSource,
  normalizeRanking,
  normalizeRankings,
  normalizeMatchKey,
  normalizeExternalRankings,
  resolveRankingsForModel,
  attachBenchmarkRankings,
  rankFromScore,
  splitModelNameConfig,
  parseArtificialAnalysisPayload,
  parseArenaPayload,
  upsertExternalRankings
};
