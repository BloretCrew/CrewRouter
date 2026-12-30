'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeExternalRankings,
  attachBenchmarkRankings,
  resolveRankingsForModel,
  rankFromScore,
  parseArtificialAnalysisPayload,
  parseArenaPayload,
  splitModelNameConfig
} = require('../utils/benchmark-rankings');
const { extractInitialModelsFromHtml } = require('../utils/benchmark-ranking-sync');

test('榜单数据规范化并保留来源图标', () => {
  const rankings = normalizeExternalRankings([
    { source: 'AA', category: 'Intelligence Index', score: '32', rank: 88, url: 'https://artificialanalysis.ai/leaderboards/models' },
    { source: 'lmarena', category: 'AI WebDev', score: 1655.88, rank: 28, config: 'Max' }
  ]);
  assert.equal(rankings.length, 2);
  assert.equal(rankings[0].source, 'artificial_analysis');
  assert.equal(rankings[0].rank, 88);
  assert.equal(rankings[1].source, 'arena');
  assert.equal(rankings[1].config, 'Max');
});

test('同来源、同类别、同配置的多个模型都会被保留', () => {
  const rankings = normalizeExternalRankings([
    { model_id: 'arnold', model_name: 'Arnold', source: 'artificial_analysis', category: 'Intelligence Index', score: 80, rank: 1 },
    { model_id: 'bert', model_name: 'Bert', source: 'artificial_analysis', category: 'Intelligence Index', score: 70, rank: 2 },
    { model_id: 'claude', model_name: 'Claude (Max)', source: 'arena', category: 'AI WebDev', score: 1800, rank: 3, config: 'Max' },
    { model_id: 'gemini', model_name: 'Gemini (Max)', source: 'arena', category: 'AI WebDev', score: 1750, rank: 4, config: 'Max' }
  ]);
  assert.equal(rankings.length, 4);
  assert.deepEqual(rankings.map(item => item.model_id), ['arnold', 'bert', 'claude', 'gemini']);
});

test('模型 ID、名称与别名可匹配外部榜单，且保留配置', () => {
  const records = [{
    model_id: 'Claude Opus 5.5', model_name: 'Claude Opus 5.5 (Max)', source: 'arena',
    source_label: 'Arena', category: 'AI WebDev', score_label: '分数', score: 1817.67,
    rank: 2, config: 'Max', updated_at: '2026-12-13', url: 'https://lmarena.ai/leaderboard/webdev'
  }];
  const matched = resolveRankingsForModel({ id: 'claude-opus-5.5', name: 'Claude Opus 5.5' }, records);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].rank, 2);
  assert.equal(matched[0].config, 'Max');
  assert.equal(matched[0].source_icon_url, '/icons/Arena.ico');
  assert.equal(matched[0].matched_model_name, 'Claude Opus 5.5 (Max)');
  assert.equal(matched[0].matched_model_id, 'Claude Opus 5.5');
});

test('带推理配置后缀的模型名可匹配榜单', () => {
  const records = [{
    model_id: 'gpt-6.3-astra', model_name: 'GPT-6.3 Astra (Max)', source: 'artificial_analysis',
    category: 'Intelligence Index', score: 64.03, rank: 2, config: 'Max'
  }];
  const matched = resolveRankingsForModel({ name: 'gpt-6.3-astra-release' }, records);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].rank, 2);
});

test('手工榜单不会被外部榜单覆盖', async () => {
  const models = [
    { id: 'manual', benchmark_rankings: [{ source: 'arena', category: 'AI WebDev', rank: 3, score: 1700 }] },
    { id: 'external' }
  ];
  await attachBenchmarkRankings({
    query: async () => ({ rows: [{ model_id: 'external', model_name: 'External', source: 'artificial_analysis', category: 'Intelligence Index', score: 80, rank: 1 }] })
  }, models);
  assert.equal(models[0].benchmark_rankings[0].rank, 3);
  assert.equal(models[1].benchmark_rankings[0].rank, 1);
});

test('按分数计算排名并解析 LMArena 名称配置', () => {
  assert.equal(rankFromScore(80, [90, 80, 70]), 2);
  assert.deepEqual(splitModelNameConfig('Claude Opus 5.5 (Max)'), {
    modelName: 'Claude Opus 5.5 (Max)', baseName: 'Claude Opus 5.5', config: 'Max'
  });
});

test('解析 Artificial Analysis 免费接口数据并按 Intelligence Index 排名', () => {
  const records = parseArtificialAnalysisPayload({
    data: [
      { id: 'a', slug: 'model-a', name: 'Model A', evaluations: { artificial_analysis_intelligence_index: 50 } },
      { id: 'b', slug: 'model-b', name: 'Model B (Max)', evaluations: { artificial_analysis_intelligence_index: 70 } },
      { id: 'c', slug: 'model-c', name: 'Model C', evaluations: { artificial_analysis_intelligence_index: null } }
    ]
  });
  assert.equal(records.length, 2);
  assert.equal(records.find(item => item.model_id === 'model-b').rank, 1);
  assert.equal(records.find(item => item.model_id === 'model-a').rank, 2);
  assert.equal(records.find(item => item.model_id === 'model-b').config, 'Max');
});

test('解析 Artificial Analysis 公开榜单页数据并按模型配置保留排名', () => {
  const flight = JSON.stringify([1, JSON.stringify({ children: [{ initialModels: [
    { id: 'a', release: { slug: 'model-a' }, name: 'Model A (Low)', suffix: 'Low', intelligenceIndex: 50 },
    { id: 'b', release: { slug: 'model-a' }, name: 'Model A (Max)', suffix: 'Max', intelligenceIndex: 70 },
    { id: 'c', release: { slug: 'model-b' }, name: 'Model B (Max)', suffix: 'Max, Default Fallback', intelligenceIndex: 60 }
  ] }] })]);
  const html = `<script>self.__next_f.push(${flight})</script>`;
  const models = extractInitialModelsFromHtml(html);
  assert.equal(models.length, 3);
  const records = parseArtificialAnalysisPayload({ models });
  assert.equal(records.length, 3);
  const max = records.find(item => item.model_name === 'Model A (Max)');
  const low = records.find(item => item.model_name === 'Model A (Low)');
  assert.equal(max.score, 70);
  assert.equal(max.rank, 1);
  assert.equal(max.config, 'Max');
  assert.equal(low.rank, 3);
  assert.equal(records.find(item => item.model_id === 'model-b').config, 'Max');
});

test('模型名带推理配置时只匹配对应配置', () => {
  const records = [
    { model_id: 'gpt-6.3-astra', model_name: 'GPT-6.3 Astra (Low)', source: 'artificial_analysis', category: 'Intelligence Index', score: 43.24, rank: 38, config: 'Low' },
    { model_id: 'gpt-6.3-astra', model_name: 'GPT-6.3 Astra (Medium)', source: 'artificial_analysis', category: 'Intelligence Index', score: 57.24, rank: 15, config: 'Medium' },
    { model_id: 'gpt-6.3-astra', model_name: 'GPT-6.3 Astra (Max)', source: 'artificial_analysis', category: 'Intelligence Index', score: 64.03, rank: 2, config: 'Max' }
  ];
  const low = resolveRankingsForModel({ name: 'gpt-6.3-astra-low' }, records);
  assert.equal(low.length, 1);
  assert.equal(low[0].config, 'Low');
  assert.equal(low[0].score, 43.24);
  const generic = resolveRankingsForModel({ name: 'gpt-6.3-astra' }, records);
  assert.equal(generic.length, 3);
  assert.equal(generic[0].config, 'Max');
});

test('Artificial Analysis 无 API Key 时回退到公开榜单页', async () => {
  const originalFetch = global.fetch;
  const flight = JSON.stringify([1, JSON.stringify({ children: [{ initialModels: [
    { id: 'a', release: { slug: 'model-a' }, name: 'Model A (Max)', suffix: 'Max', intelligenceIndex: 70 }
  ] }] })]);
  global.fetch = async url => {
    assert.match(String(url), /\/leaderboards\/models$/);
    return { ok: true, status: 200, text: async () => `<script>self.__next_f.push(${flight})</script>` };
  };
  try {
    const { fetchArtificialAnalysis } = require('../utils/benchmark-ranking-sync');
    const records = await fetchArtificialAnalysis({
      config: { apiKey: '', baseUrl: 'https://artificialanalysis.ai' }
    });
    assert.equal(records.length, 1);
    assert.equal(records[0].model_id, 'model-a');
    assert.equal(records[0].rank, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('Artificial Analysis 分页拉取所有页面并跨页计算排名', async () => {
  const originalFetch = global.fetch;
  const requestedPages = [];
  global.fetch = async url => {
    const page = Number(new URL(url).searchParams.get('page'));
    requestedPages.push(page);
    const rowsByPage = {
      1: [
        { id: 'a', slug: 'model-a', name: 'Model A', evaluations: { artificial_analysis_intelligence_index: 50 } }
      ],
      2: [
        { id: 'b', slug: 'model-b', name: 'Model B (Max)', evaluations: { artificial_analysis_intelligence_index: 70 } },
        { id: 'a', slug: 'model-a', name: 'Model A', evaluations: { artificial_analysis_intelligence_index: 50 } }
      ]
    };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: rowsByPage[page] || [],
        pagination: { page, total_pages: 2, has_more: page < 2 }
      })
    };
  };
  try {
    const { fetchArtificialAnalysis } = require('../utils/benchmark-ranking-sync');
    const records = await fetchArtificialAnalysis({
      config: { apiKey: 'test-key', baseUrl: 'https://artificialanalysis.ai' }
    });
    assert.deepEqual(requestedPages, [1, 2]);
    assert.equal(records.length, 2);
    assert.equal(records.find(item => item.model_id === 'model-b').rank, 1);
    assert.equal(records.find(item => item.model_id === 'model-a').rank, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test('Artificial Analysis 根据 total_pages 停止分页，并优先保留有分数的重复模型', async () => {
  const originalFetch = global.fetch;
  const requestedPages = [];
  global.fetch = async url => {
    const page = Number(new URL(url).searchParams.get('page'));
    requestedPages.push(page);
    const rowsByPage = {
      1: [
        { id: 'a', slug: 'model-a', name: 'Model A', evaluations: { artificial_analysis_intelligence_index: null } },
        { id: 'a2', slug: 'model-a', name: 'Model A', evaluations: { artificial_analysis_intelligence_index: 50 } }
      ],
      2: [
        { id: 'b', slug: 'model-b', name: 'Model B', evaluations: { artificial_analysis_intelligence_index: 70 } }
      ]
    };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: rowsByPage[page] || [],
        pagination: { page, total_pages: 2 }
      })
    };
  };
  try {
    const { fetchArtificialAnalysis } = require('../utils/benchmark-ranking-sync');
    const records = await fetchArtificialAnalysis({
      config: { apiKey: 'test-key', baseUrl: 'https://artificialanalysis.ai' }
    });
    assert.deepEqual(requestedPages, [1, 2]);
    assert.equal(records.length, 2);
    assert.equal(records.find(item => item.model_id === 'model-a').score, 50);
  } finally {
    global.fetch = originalFetch;
  }
});

test('外部榜单缺少 model_id 时回退使用 model_name 作为匹配键', () => {
  const rankings = normalizeExternalRankings([{
    model_name: 'Model Named Only', source: 'arena', category: 'AI WebDev', rank: 5
  }]);
  assert.equal(rankings.length, 1);
  assert.equal(rankings[0].model_id, 'Model Named Only');
  assert.equal(rankings[0].model_name, 'Model Named Only');
});

test('Artificial Analysis 分页保护会阻止无限拉取', async () => {
  const originalFetch = global.fetch;
  let requestCount = 0;
  global.fetch = async () => {
    requestCount++;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [{ id: `model-${requestCount}`, slug: `model-${requestCount}`, name: `Model ${requestCount}`,
          evaluations: { artificial_analysis_intelligence_index: 50 } }],
        pagination: { page: requestCount, total_pages: 999, has_more: true }
      })
    };
  };
  try {
    const { fetchArtificialAnalysis } = require('../utils/benchmark-ranking-sync');
    await assert.rejects(
      fetchArtificialAnalysis({ config: { apiKey: 'test-key', baseUrl: 'https://artificialanalysis.ai' } }),
      error => error.code === 'BENCHMARK_SOURCE_PAGE_LIMIT'
    );
    assert.equal(requestCount, 20);
  } finally {
    global.fetch = originalFetch;
  }
});

test('解析 LMArena 榜单并去除匹配键中的配置后缀', () => {
  const records = parseArenaPayload({
    rows: [{ row: {
      model_name: 'Claude Opus 5.5 (Max)', rating: 1817.67, rank: 2, category: 'overall',
      leaderboard_publish_date: '2026-12-13'
    } }]
  }, { config: 'webdev', categoryLabel: 'AI WebDev' });
  assert.equal(records.length, 1);
  assert.equal(records[0].model_id, 'Claude Opus 5.5');
  assert.equal(records[0].config, 'Max');
  assert.equal(records[0].category, 'AI WebDev');
  assert.equal(records[0].rank, 2);
});

test('Arena 分页拉取全量数据而不是只读取前 100 条', async () => {
  const originalFetch = global.fetch;
  const requestedOffsets = [];
  global.fetch = async url => {
    const parsed = new URL(url);
    const offset = Number(parsed.searchParams.get('offset'));
    requestedOffsets.push(offset);
    const allRows = [
      { model_name: 'Model A (Max)', rating: 1900, rank: 1, category: 'overall', leaderboard_publish_date: '2026-12-14' },
      { model_name: 'Model B', rating: 1850, rank: 2, category: 'overall', leaderboard_publish_date: '2026-12-14' },
      { model_name: 'Model C', rating: 1800, rank: 3, category: 'overall', leaderboard_publish_date: '2026-12-14' }
    ];
    const rows = allRows.slice(offset, offset + 2).map((row, index) => ({ row_idx: offset + index, row }));
    return {
      ok: true,
      status: 200,
      json: async () => ({ rows, num_rows_total: allRows.length, num_rows_per_page: 2 })
    };
  };
  try {
    const { fetchArena } = require('../utils/benchmark-ranking-sync');
    const records = await fetchArena({
      config: { dataset: 'lmarena-ai/leaderboard-dataset', arenaConfigs: ['webdev'] }
    });
    assert.deepEqual(requestedOffsets, [0, 2]);
    assert.equal(records.length, 3);
    assert.equal(records.find(item => item.model_id === 'Model C').rank, 3);
  } finally {
    global.fetch = originalFetch;
  }
});

test('浏览器端榜单解析可校验 JSON 并映射图标', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const window = {};
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '../../public/js/shared/benchmark-rankings.js'), 'utf8'), { window });
  const parsed = window.BenchmarkRankings.parse('[{"source":"arena","category":"AI WebDev","rank":28,"score":1655.88}]');
  assert.equal(parsed[0].source_icon_url, '/icons/Arena.ico');
  assert.throws(() => window.BenchmarkRankings.parse('{bad'), /JSON/);
});

test('浏览器端榜单解析也会保留同来源同配置的多个模型', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const window = {};
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '../../public/js/shared/benchmark-rankings.js'), 'utf8'), { window });
  const parsed = window.BenchmarkRankings.normalize([
    { model_id: 'a', source: 'arena', category: 'AI WebDev', config: 'Max', rank: 1 },
    { model_id: 'b', source: 'arena', category: 'AI WebDev', config: 'Max', rank: 2 }
  ]);
  assert.equal(parsed.length, 2);
});

test('浏览器端榜单卡面不显示 Max，气泡保留完整配置信息', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const window = {};
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '../../public/js/shared/benchmark-rankings.js'), 'utf8'), { window });
  const html = window.BenchmarkRankings.render({
    benchmark_rankings: [{
      source: 'arena', source_label: 'Arena', category: 'AI WebDev', score_label: '分数',
      score: 1655.88, rank: 28, config: 'Max', updated_at: '2026-12-17',
      url: 'https://lmarena.ai/leaderboard/webdev'
    }]
  });
  assert.match(html, /class="ml-benchmark-rank">#28</);
  assert.doesNotMatch(html, /class="ml-benchmark-rank">[^<]*Max/);
  assert.match(html, /模型配置/);
  assert.match(html, /Max/);
  assert.match(html, /Arena · AI WebDev/);
});

test('浏览器端匹配模型数据后提供规范模型名与详细信息气泡', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const window = {};
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '../../public/js/shared/benchmark-rankings.js'), 'utf8'), { window });
  const model = {
    id: 'local-id',
    name: 'provider-call-name',
    alias: 'my-alias',
    upstream_model_id: 'vendor/model-id',
    provider_name: 'Provider One',
    series: 'Claude',
    description: 'A detailed model description',
    benchmark_rankings: [{
      source: 'arena', source_label: 'Arena', category: 'AI WebDev', score_label: '分数',
      score: 1817.67, rank: 2, config: 'Max', updated_at: '2026-12-13',
      matched_model_id: 'claude-opus-5.5', matched_model_name: 'Claude Opus 5.5 (Max)',
      url: 'https://lmarena.ai/leaderboard/webdev'
    }]
  };
  const matched = window.BenchmarkRankings.matchedModel(model);
  assert.equal(matched.name, 'Claude Opus 5.5 (Max)');
  const html = window.BenchmarkRankings.renderModelInfo(model);
  assert.match(html, /Claude Opus 5\.5 \(Max\)/);
  assert.match(html, /模型详细信息/);
  assert.match(html, /模型调用名/);
  assert.match(html, /provider-call-name/);
  assert.match(html, /Arena · AI WebDev/);
  assert.match(html, /#2/);
  assert.match(html, /Provider One/);
  assert.match(html, /A detailed model description/);
  assert.equal(window.BenchmarkRankings.matchedModel({
    name: 'unmatched',
    benchmark_rankings: [{ source: 'arena', category: 'AI WebDev', rank: 3 }]
  }), null);
});

test('密钥模型队列场景会返回榜单与系列图标字段', async () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../routes/user/keys-models.js'), 'utf8');
  const start = source.indexOf("router.get('/api-keys/:id/models',");
  const end = source.indexOf('\n});', start) + 4;
  let handler;
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM api_key_models/.test(sql)) return { rows: [{ model_id: 'm1', sort_order: 0, name: 'Claude', series: 'Claude', upstream_model_id: 'anthropic/claude-sonnet-5' }] };
      if (/FROM user_teams/.test(sql)) return { rows: [{ team_id: 1 }] };
      if (/SELECT DISTINCT m\.id/.test(sql)) return { rows: [{ id: 'm1', name: 'Claude', series: 'Claude', upstream_model_id: 'anthropic/claude-sonnet-5', benchmark_rankings: [] }] };
      if (/FROM series/.test(sql)) return { rows: [{ name: 'Claude', icon_url: '/icons/series/claude.svg' }] };
      if (/FROM model_benchmark_rankings/.test(sql)) return { rows: [{ model_id: 'claude-sonnet-5', model_name: 'Claude Sonnet 5', source: 'arena', category: 'AI WebDev', score: 1655.88, rank: 28, config: 'Max' }] };
      return { rows: [] };
    }
  };
  const vm = require('node:vm');
  vm.runInNewContext(source.slice(start, end), {
    router: { get(_route, ...handlers) { handler = handlers.at(-1); } },
    requireAuth() {}, pool, Logger: { error() {} },
    getApiKeyAccess: async () => ({ owner_user_id: 1 }),
    listVirtualModelsForKey: async () => [],
    virtualModelIdFromRef: () => null,
    attachBenchmarkRankings: require('../utils/benchmark-rankings').attachBenchmarkRankings,
    normalizeExternalRankings: require('../utils/benchmark-rankings').normalizeExternalRankings,
    attachModelSeriesIcons: require('../utils/model-series').attachModelSeriesIcons,
    parseInt
  });
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
  await handler({ params: { id: '1' }, authUser: { id: 1 } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.data.queue[0].series_icon_url, '/icons/series/claude.svg');
  assert.equal(res.data.queue[0].benchmark_rankings[0].rank, 28);
  assert.equal(res.data.models[0].series_icon_url, '/icons/series/claude.svg');
  assert.equal(res.data.models[0].benchmark_rankings[0].rank, 28);
  assert(calls.some(call => /FROM series/.test(call.sql)));
});

test('榜单持久化会保留同来源同类别的多个模型并替换旧行', async () => {
  const { upsertExternalRankings } = require('../utils/benchmark-rankings');
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      return { rowCount: 1 };
    }
  };
  const inserted = await upsertExternalRankings(client, [
    { model_id: 'arnold', model_name: 'Arnold', source: 'artificial_analysis', category: 'Intelligence Index', score: 80, rank: 1 },
    { model_id: 'bert', model_name: 'Bert', source: 'artificial_analysis', category: 'Intelligence Index', score: 70, rank: 2 }
  ]);
  assert.equal(inserted, 2);
  assert.match(queries[0].sql, /DELETE FROM model_benchmark_rankings/);
  assert.deepEqual(queries[0].params[2], ['arnold', 'bert']);
  assert.equal(queries.filter(item => item.sql.includes('INSERT INTO model_benchmark_rankings')).length, 2);
});

test('同步外部榜单使用数据库配置而不是环境变量', async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  process.env.ARTIFICIAL_ANALYSIS_API_KEY = 'env-secret-must-not-be-used';
  let requestHeaders = null;
  global.fetch = async (_url, options = {}) => {
    requestHeaders = options.headers || {};
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [{ id: 'a', slug: 'model-a', name: 'Model A', evaluations: { artificial_analysis_intelligence_index: 70 } }],
        pagination: { page: 1, total_pages: 1, has_more: false },
      }),
    };
  };
  try {
    const { fetchArtificialAnalysis } = require('../utils/benchmark-ranking-sync');
    const records = await fetchArtificialAnalysis({
      config: { apiKey: 'db-secret', baseUrl: 'https://artificialanalysis.ai' }
    });
    assert.equal(records.length, 1);
    assert.equal(requestHeaders['x-api-key'], 'db-secret');
    assert.notEqual(requestHeaders['x-api-key'], process.env.ARTIFICIAL_ANALYSIS_API_KEY);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
    else process.env.ARTIFICIAL_ANALYSIS_API_KEY = originalKey;
  }
});
