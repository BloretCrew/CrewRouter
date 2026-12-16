'use strict';

const config = require('../config-loader');
const {
  normalizeExternalRankings,
  parseArtificialAnalysisPayload,
  parseArenaPayload,
  upsertExternalRankings
} = require('./benchmark-rankings');

const ARENA_CONFIG_LABELS = {
  webdev: 'AI WebDev',
  agent: 'Agent',
  vision: 'Vision',
  text: 'Text'
};
const MAX_ARENA_PAGES = 30;
const ARTIFICIAL_ANALYSIS_LEADERBOARD_PATH = '/leaderboards/models';

function apiKey() {
  return String(process.env.ARTIFICIAL_ANALYSIS_API_KEY
    || process.env.CR_ARTIFICIAL_ANALYSIS_API_KEY
    || config.benchmarkRankings?.artificialAnalysisApiKey
    || '').trim();
}

function artificialAnalysisBaseUrl() {
  return String(process.env.CR_ARTIFICIAL_ANALYSIS_BASE_URL
    || config.benchmarkRankings?.artificialAnalysisBaseUrl
    || 'https://artificialanalysis.ai').replace(/\/+$/, '');
}

const MAX_ARTIFICIAL_ANALYSIS_PAGES = 20;

function arenaConfigs() {
  const configured = config.benchmarkRankings?.lmarenaConfigs;
  const raw = process.env.CR_LMARENA_CONFIGS
    || (Array.isArray(configured) ? configured.join(',') : configured)
    || 'webdev';
  return raw.split(',').map(item => item.trim()).filter(Boolean);
}

async function connectTransaction(db) {
  if (typeof db.connect === 'function') {
    const client = await db.connect();
    return {
      client,
      async close() { client.release(); }
    };
  }
  return {
    client: db,
    async close() {}
  };
}

function sourceError(message, status = 502, code = 'BENCHMARK_SYNC_FAILED') {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

async function fetchJson(url, options = {}) {
  const { sourceLabel, ...fetchOptions } = options;
  let response;
  try {
    response = await fetch(url, {
      ...fetchOptions,
      signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/json', ...(fetchOptions.headers || {}) }
    });
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw sourceError(timeout ? '榜单接口请求超时' : '无法连接榜单接口', timeout ? 504 : 502, 'BENCHMARK_SOURCE_UNREACHABLE');
  }
  if (!response.ok) {
    if (sourceLabel === 'Arena' && (response.status === 401 || response.status === 403)) {
      throw sourceError('Arena 数据集接口拒绝访问', 502, 'BENCHMARK_SOURCE_UNAUTHORIZED');
    }
    if (response.status === 401 || response.status === 403) {
      throw sourceError('Artificial Analysis API Key 无效或权限不足', 502, 'BENCHMARK_SOURCE_UNAUTHORIZED');
    }
    if (response.status === 429) {
      throw sourceError('榜单接口已达到请求频率限制，请稍后重试', 429, 'BENCHMARK_SOURCE_RATE_LIMITED');
    }
    throw sourceError(`榜单接口返回 HTTP ${response.status}`, 502, 'BENCHMARK_SOURCE_HTTP_ERROR');
  }
  try {
    return await response.json();
  } catch (_) {
    throw sourceError('榜单接口返回了无效 JSON', 502, 'BENCHMARK_SOURCE_INVALID_JSON');
  }
}

async function fetchText(url, options = {}) {
  const { sourceLabel, ...fetchOptions } = options;
  let response;
  try {
    response = await fetch(url, {
      ...fetchOptions,
      signal: AbortSignal.timeout(30000),
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'Mozilla/5.0 (compatible; CrewRouterBenchmarkSync/1.0)',
        ...(fetchOptions.headers || {})
      }
    });
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw sourceError(timeout ? '榜单页面请求超时' : '无法连接榜单页面', timeout ? 504 : 502, 'BENCHMARK_SOURCE_UNREACHABLE');
  }
  if (!response.ok) {
    if (response.status === 429) {
      throw sourceError('榜单页面已达到请求频率限制，请稍后重试', 429, 'BENCHMARK_SOURCE_RATE_LIMITED');
    }
    throw sourceError(`${sourceLabel || '榜单页面'}返回 HTTP ${response.status}`, 502, 'BENCHMARK_SOURCE_HTTP_ERROR');
  }
  return response.text();
}

function extractInitialModelsFromHtml(html) {
  const source = String(html || '');
  const chunks = source.matchAll(/self\.__next_f\.push\((.*?)\)<\/script>/gs);
  const candidates = [];
  for (const chunk of chunks) {
    let payload;
    try { payload = JSON.parse(chunk[1]); } catch (_) { continue; }
    if (typeof payload?.[1] === 'string') candidates.push(payload[1]);
  }
  if (!candidates.length) candidates.push(source);
  for (const flight of candidates) {
    const marker = flight.indexOf('"initialModels"');
    if (marker < 0) continue;
    const start = flight.indexOf('[', marker);
    if (start < 0) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < flight.length; index += 1) {
      const char = flight[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '[') depth += 1;
      else if (char === ']') {
        depth -= 1;
        if (depth === 0) {
          try {
            const models = JSON.parse(flight.slice(start, index + 1));
            if (Array.isArray(models)) return models;
          } catch (_) { break; }
        }
      }
    }
  }
  return null;
}

async function fetchArtificialAnalysisLeaderboardPage() {
  const baseUrl = artificialAnalysisBaseUrl();
  const html = await fetchText(`${baseUrl}${ARTIFICIAL_ANALYSIS_LEADERBOARD_PATH}`, {
    sourceLabel: 'Artificial Analysis'
  });
  const models = extractInitialModelsFromHtml(html);
  if (!models?.length) {
    throw sourceError('Artificial Analysis 公开榜单页未返回可解析的模型数据', 502, 'BENCHMARK_SOURCE_PARSE_FAILED');
  }
  return models;
}

async function fetchArtificialAnalysis() {
  const key = apiKey();
  if (!key) return fetchArtificialAnalysisLeaderboardPage().then(models => parseArtificialAnalysisPayload({ models }));
  const baseUrl = artificialAnalysisBaseUrl();
  const rows = [];
  const seen = new Map();
  let page = 1;
  let hitPageLimit = false;
  while (page <= MAX_ARTIFICIAL_ANALYSIS_PAGES) {
    const url = new URL(`${baseUrl}/api/v2/language/models/free`);
    url.searchParams.set('page', String(page));
    const payload = await fetchJson(url.toString(), {
      sourceLabel: 'Artificial Analysis',
      headers: { 'x-api-key': key }
    });
    const pageRows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
    for (const item of pageRows) {
      const itemKey = String(item?.slug || item?.id || item?.name || '').trim().toLowerCase();
      if (!itemKey) continue;
      const existingIndex = seen.get(itemKey);
      if (existingIndex !== undefined) {
        const existingRaw = rows[existingIndex]?.evaluations?.artificial_analysis_intelligence_index;
        const nextRaw = item?.evaluations?.artificial_analysis_intelligence_index;
        const existingScore = existingRaw == null || existingRaw === '' ? null : Number(existingRaw);
        const nextScore = nextRaw == null || nextRaw === '' ? null : Number(nextRaw);
        if ((existingScore === null || !Number.isFinite(existingScore)) && nextScore !== null && Number.isFinite(nextScore)) {
          rows[existingIndex] = item;
        }
        continue;
      }
      seen.set(itemKey, rows.length);
      rows.push(item);
    }
    const pagination = payload?.pagination || {};
    const totalPages = Number(pagination.total_pages);
    const reachedTotalPages = Number.isFinite(totalPages) && totalPages > 0 && page >= totalPages;
    if (pagination.has_more === false || reachedTotalPages || !pageRows.length) break;
    if (page >= MAX_ARTIFICIAL_ANALYSIS_PAGES) {
      hitPageLimit = true;
      break;
    }
    page += 1;
  }
  if (hitPageLimit) {
    throw sourceError(
      `Artificial Analysis 分页超过 ${MAX_ARTIFICIAL_ANALYSIS_PAGES} 页保护上限，未能完成同步`,
      502,
      'BENCHMARK_SOURCE_PAGE_LIMIT'
    );
  }
  const records = parseArtificialAnalysisPayload({ data: rows });
  if (!records.length) throw sourceError('Artificial Analysis 未返回可用的 Intelligence Index 数据', 502, 'BENCHMARK_SOURCE_EMPTY');
  return records;
}

async function fetchArena() {
  const dataset = config.benchmarkRankings?.lmarenaDataset || 'lmarena-ai/leaderboard-dataset';
  const records = [];
  for (const arenaConfig of arenaConfigs()) {
    const rows = [];
    let offset = 0;
    let total = Infinity;
    let pageCount = 0;
    while (offset < total) {
      if (pageCount >= MAX_ARENA_PAGES) {
        throw sourceError(`Arena 分页超过 ${MAX_ARENA_PAGES} 页保护上限，未能完成同步`, 502, 'BENCHMARK_SOURCE_PAGE_LIMIT');
      }
      const url = new URL('https://datasets-server.huggingface.co/rows');
      url.searchParams.set('dataset', dataset);
      url.searchParams.set('config', arenaConfig);
      url.searchParams.set('split', 'latest');
      url.searchParams.set('offset', String(offset));
      url.searchParams.set('length', '100');
      const payload = await fetchJson(url.toString(), { sourceLabel: 'Arena' });
      const pageRows = Array.isArray(payload?.rows) ? payload.rows : [];
      const reportedTotal = Number(payload?.num_rows_total);
      if (Number.isFinite(reportedTotal) && reportedTotal >= 0) total = reportedTotal;
      if (!pageRows.length) break;
      rows.push(...pageRows.map(row => row?.row || row));
      offset += pageRows.length;
      pageCount += 1;
    }
    const parsedRows = parseArenaPayload({ rows }, {
      config: arenaConfig,
      categoryLabel: ARENA_CONFIG_LABELS[arenaConfig] || arenaConfig
    });
    records.push(...parsedRows);
  }
  if (!records.length) throw sourceError('Arena 未返回可用的榜单数据', 502, 'BENCHMARK_SOURCE_EMPTY');
  return records;
}

async function syncExternalBenchmarks(db, sources = ['artificial_analysis', 'arena']) {
  const wanted = new Set(Array.isArray(sources) ? sources : [sources]);
  const results = [];
  for (const source of wanted) {
    try {
      const records = source === 'artificial_analysis' ? await fetchArtificialAnalysis()
        : source === 'arena' ? await fetchArena()
          : null;
      if (!records) throw sourceError(`未知榜单来源: ${source}`, 400, 'BENCHMARK_SOURCE_UNKNOWN');
      const transaction = await connectTransaction(db);
      const { client } = transaction;
      try {
        await client.query('BEGIN');
        const categories = [...new Set(records.map(record => record.category))];
        await client.query('DELETE FROM model_benchmark_rankings WHERE source = $1 AND category = ANY($2::text[])', [source, categories]);
        const synced = await upsertExternalRankings(client, records);
        await client.query('COMMIT');
        results.push({ source, ok: true, synced, categories });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        await transaction.close();
      }
    } catch (error) {
      results.push({
        source,
        ok: false,
        status: error.status || 500,
        code: error.code || 'BENCHMARK_SYNC_FAILED',
        error: error.message || '榜单同步失败'
      });
    }
  }
  return results;
}

async function importExternalBenchmarks(db, payload) {
  const records = normalizeExternalRankings(payload);
  if (!records.length) throw sourceError('请提供有效的榜单数组', 400, 'BENCHMARK_IMPORT_INVALID');
  const transaction = await connectTransaction(db);
  const { client } = transaction;
  try {
    await client.query('BEGIN');
    const groups = new Map();
    for (const record of records) {
      const key = `${record.source}::${record.category}`;
      if (!groups.has(key)) groups.set(key, { source: record.source, category: record.category });
    }
    for (const group of groups.values()) {
      await client.query('DELETE FROM model_benchmark_rankings WHERE source = $1 AND category = $2', [group.source, group.category]);
    }
    const imported = await upsertExternalRankings(client, records);
    await client.query('COMMIT');
    return { imported, groups: [...groups.values()] };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await transaction.close();
  }
}

module.exports = {
  ARENA_CONFIG_LABELS,
  arenaConfigs,
  extractInitialModelsFromHtml,
  fetchArtificialAnalysis,
  fetchArtificialAnalysisLeaderboardPage,
  fetchArena,
  syncExternalBenchmarks,
  importExternalBenchmarks
};
