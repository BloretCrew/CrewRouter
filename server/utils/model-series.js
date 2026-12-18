'use strict';

// Series family aliases used to resolve model brand icons. Keep this list
// conservative: aggregator/stealth models without a public brand must not be
// mapped to an unrelated vendor.
const SERIES_ALIASES = {
  claude: ['claude', 'anthropic'],
  gpt: ['gpt', 'openai', 'o1', 'o3', 'o4', 'codex', 'davinci', 'babbage', 'whisper', 'tts', 'embedding', 'sora'],
  gemini: ['gemini', 'google', 'veo', 'lyria'],
  gemma: ['gemma'],
  deepseek: ['deepseek', 'deepseek-ai'],
  glm: ['glm', 'zhipu', 'chatglm', 'z-ai', 'thudm'],
  minimax: ['minimax', 'minimaxai', 'hailuo', 'speech-02', 'speech-2-6', 'speech-2-8', 'speech-26', 'speech-28'],
  qwen: ['qwen', 'qwq', 'qvq'],
  'xiaomi-mimo': ['mimo', 'xiaomi-mimo', 'xiaomi mimo', 'xiaomimimo'],
  hunyuan: ['hunyuan', 'tencent', 'tencent hy', 'hy3', 'hy4'],
  opencode: ['opencode'],
  crewrouter: ['crewrouter'],
  grok: ['grok', 'xai', 'x-ai'],
  kimi: ['kimi', 'moonshot', 'moonshotai'],
  meta: ['muse', 'meta', 'meta-llama', 'llama', 'hermes', 'dolphin', 'mythomax', 'rocinante', 'euryale', 'remm', 'cydonia', 'unslopnemo', 'magnum'],
  mistral: ['mistral', 'mistralai', 'mixtral', 'devstral', 'pixtral', 'voxtral', 'codestral', 'ministral'],
  nvidia: ['nemotron', 'nvidia', 'ising-calibration'],
  step: ['step', 'stepfun', 'stepfun-ai', 'stepaudio'],
  bytedance: ['doubao', 'seed', 'seedream', 'seedance', 'dreamina', 'bytedance', 'bytedance-seed', 'ui-tars'],
  baidu: ['ernie', 'wenxin', 'baidu', 'qianfan'],
  alibaba: ['alibaba', 'qianwen', 'wen', 'wan', 'wanx', 'happywan', 'bailian', 'tongyi', 'z-image', 'zimage'],
  longcat: ['longcat'],
  perplexity: ['pplx', 'perplexity'],
  midjourney: ['mj', 'midjourney'],
  cohere: ['cohere', 'command', 'commanda', 'embed-v4', 'embed-v5', 'rerank', 'north-mini-code'],
  elevenlabs: ['elevenlabs', 'eleven', 'scribe'],
  kling: ['kling', 'klingai'],
  vidu: ['vidu', 'viduq'],
  liquid: ['liquid', 'liquidai', 'lfm'],
  sakana: ['sakana', 'fugu'],
  upstage: ['upstage', 'solar'],
  morph: ['morph'],
  happyhorse: ['happyhorse'],
  ling: ['ling', 'lingsante', 'inclusionai', 'inclusion'],
  typesafe: ['typesafe', 'typesafe-ai', 'typesafeai', 'jev'],
  reflection: ['reflection', 'reflection-ai', 'reflectionai', 'beam'],
  microsoft: ['microsoft', 'azure', 'phi', 'wizardlm', 'mai-image'],
  aws: ['amazon', 'aws', 'nova', 'ergo'],
  'thinking-machines': ['thinkingmachines', 'thinking-machines', 'inkling'],
  subq: ['subq'],

  poolside: ['poolside', 'laguna'],
  kwaipilot: ['kwaipilot', 'kat-coder', 'kat'],
  inception: ['inception', 'mercury'],
  ibm: ['ibm', 'ibm-granite', 'granite'],
  ai2: ['ai2', 'allenai', 'olmo'],
  baichuan: ['baichuan'],
  dbrx: ['dbrx', 'databricks'],
  arcee: ['arcee', 'arcee-ai', 'trinity', 'virtuoso'],
  fireworks: ['fireworks'],
  reka: ['reka', 'rekaai'],
  sensenova: ['sensenova'],
  snowflake: ['snowflake', 'arctic-embed'],
  spark: ['spark', 'sparkdesk', 'iflytek'],
  flux: ['flux', 'bfl', 'black-forest-labs'],
  pixverse: ['pixverse'],
  suno: ['suno'],
  internlm: ['internlm', 'intern-s2', 'intern'],
  aion: ['aion', 'aion-labs', 'aionlabs'],
  nex: ['nex', 'nex-agi'],
  moondream: ['moondream'],
  fastino: ['fastino'],
  particle: ['particle', 'particle-ai'],
  prism: ['prism', 'prism-ml'],
  recursive: ['recursive'],
  radixark: ['radixark'],
  xingchen: ['xingchen', 'xingchen-agi', 'xing'],
  ricursiveai: ['ricursiveai', 'ricursive'],
  motif: ['motif', 'motif-technologies'],
  scaledown: ['scaledown'],
  neohorse: ['neohorse'],
  kt: ['kt'],
  baai: ['baai', 'bge'],
  bigcode: ['bigcode', 'starcoder'],
  deepcogito: ['deepcogito', 'cogito'],
  dots: ['dots-studio', 'dots'],
  elorian: ['elorian'],
  funaudio: ['funaudiollm', 'sensevoice'],
  inference: ['inference-net'],
  kolors: ['kwai-kolors', 'kolors'],
  mancer: ['mancer', 'weaver'],
  netease: ['netease-youdao', 'bce-embedding', 'bce-reranker'],
  perceptron: ['perceptron'],
  relace: ['relace'],
  sao10k: ['sao10k', 'lunaris'],
  teleai: ['teleai', 'telespeech'],
  thedrummer: ['thedrummer', 'skyfall'],
  unbiased: ['unbiased', 'pareto'],
  writer: ['writer', 'palmyra'],
  apodex: ['apodex'],
  minicpm: ['minicpm', 'openbmb'],
  agnes: ['agnes', 'sapiens']
};

const NAMESPACE_ALIASES = {
  openai: 'gpt',
  anthropic: 'claude',
  google: 'gemini',
  deepseek: 'deepseek',
  'deepseek-ai': 'deepseek',
  qwen: 'qwen',
  alibaba: 'alibaba',
  baidu: 'baidu',
  bytedance: 'bytedance',
  'bytedance-seed': 'bytedance',
  mistralai: 'mistral',
  moonshotai: 'kimi',
  'x-ai': 'grok',
  tencent: 'hunyuan',
  'z-ai': 'glm',
  zhipu: 'glm',
  thudm: 'glm',
  minimax: 'minimax',
  minimaxai: 'minimax',
  cohere: 'cohere',
  perplexity: 'perplexity',
  'perplexity-ai': 'perplexity',
  nvidia: 'nvidia',
  microsoft: 'microsoft',
  meta: 'meta',
  'meta-llama': 'meta',
  xiaomi: 'xiaomi-mimo',
  'xiaomi-mimo': 'xiaomi-mimo',
  elevenlabs: 'elevenlabs',
  kling: 'kling',
  klingai: 'kling',
  vidu: 'vidu',
  liquid: 'liquid',
  liquidai: 'liquid',
  sakana: 'sakana',
  upstage: 'upstage',
  inclusionai: 'ling',
  inclusion: 'ling',
  antgroup: 'ling',
  morph: 'morph',
  happyhorse: 'happyhorse',
  typesafe: 'typesafe',
  typesafeai: 'typesafe',
  reflection: 'reflection',
  reflectionai: 'reflection',
  'reflection-ai': 'reflection',
  amazon: 'aws',
  aws: 'aws',
  thinkingmachines: 'thinking-machines',
  'thinking-machines': 'thinking-machines',
  subq: 'subq',
  xingchen: 'xingchen',
  xing: 'xingchen',
  'xingchen-agi': 'xingchen',
  openbmb: 'minicpm',
  sapiens: 'agnes',
  poolside: 'poolside',
  kwaipilot: 'kwaipilot',
  inception: 'inception',
  'ibm-granite': 'ibm',
  ibm: 'ibm',
  allenai: 'ai2',
  ai2: 'ai2',
  baichuan: 'baichuan',
  dbrx: 'dbrx',
  'arcee-ai': 'arcee',
  arcee: 'arcee',
  fireworks: 'fireworks',
  rekaai: 'reka',
  reka: 'reka',
  sensenova: 'sensenova',
  snowflake: 'snowflake',
  spark: 'spark',
  iflytek: 'spark',
  iflytekcloud: 'spark',
  flux: 'flux',
  'black-forest-labs': 'flux',
  pixverse: 'pixverse',
  suno: 'suno',
  internlm: 'internlm',
  'aion-labs': 'aion',
  'nex-agi': 'nex',
  moondream: 'moondream',
  fastino: 'fastino',
  'particle-ai': 'particle',
  'prism-ml': 'prism',
  recursive: 'recursive',
  ricursiveai: 'ricursiveai',
  radixark: 'radixark',
  'motif-technologies': 'motif',
  scaledown: 'scaledown',
  neohorse: 'neohorse',
  kt: 'kt',
  midm: 'kt',
  baai: 'baai',
  bigcode: 'bigcode',
  deepcogito: 'deepcogito',
  'dots-studio': 'dots',
  elorian: 'elorian',
  funaudiollm: 'funaudio',
  'inference-net': 'inference',
  'kwai-kolors': 'kolors',
  mancer: 'mancer',
  'netease-youdao': 'netease',
  perceptron: 'perceptron',
  relace: 'relace',
  sao10k: 'sao10k',
  teleai: 'teleai',
  thedrummer: 'thedrummer',
  unbiased: 'unbiased',
  writer: 'writer',
  apodex: 'apodex'
};

function stripModelPrefix(value) {
  return String(value ?? '').trim().replace(/^~+/, '');
}

function namespaceOf(value) {
  const raw = stripModelPrefix(value).toLowerCase();
  const slash = raw.indexOf('/');
  if (slash <= 0) return '';
  return raw.slice(0, slash).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function normalizeKey(value) {
  return stripModelPrefix(value)
    .toLowerCase()
    .replace(/^[^/]+\//, '')
    .replace(/[:：].*$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function firstToken(value) {
  return normalizeKey(value).split('-')[0] || '';
}

function modelTokens(value) {
  return normalizeKey(value).split('-').filter(Boolean);
}

function resolveSeriesKey(value) {
  const normalized = normalizeKey(value);
  if (!normalized) return '';
  for (const [key, aliases] of Object.entries(SERIES_ALIASES)) {
    const normalizedKey = normalizeKey(key);
    if (normalizedKey === normalized || aliases.some(alias => normalizeKey(alias) === normalized)) return normalizedKey;
  }
  return '';
}

function resolveCanonicalSeriesKey(value) {
  const normalized = normalizeKey(value);
  if (!normalized) return '';
  for (const key of Object.keys(SERIES_ALIASES)) {
    if (normalizeKey(key) === normalized) return normalizeKey(key);
  }
  return resolveSeriesKey(normalized);
}

function resolveNamespaceKey(value) {
  const ns = namespaceOf(value);
  if (!ns) return '';
  return NAMESPACE_ALIASES[ns] || '';
}

// Compact prefixes are only used where a vendor naming convention is known.
// Keep this explicit so unrelated names such as katana-7b or rival-model do not
// get mapped to Kat Coder or NVIDIA.
const COMPACT_ALIASES = {
  kat: 'kwaipilot',
  katcoder: 'kwaipilot',
  xing4: 'xingchen',
  xingchen: 'xingchen',
  xingchenagi: 'xingchen',
  midm: 'kt',
  hailuo: 'minimax',
  riva: 'nvidia',
  zimage: 'alibaba'
};

// Multi-token prefixes whose vendor is unambiguous. They are checked against
// the start of the normalized bare model name so short generic words such as
// speech or north never become broad vendor matches.
const MULTI_TOKEN_PREFIX_ALIASES = {
  'speech-02': 'minimax',
  'speech-26': 'minimax',
  'speech-28': 'minimax',
  'speech-2-6': 'minimax',
  'speech-2-8': 'minimax',
  'embed-v4': 'cohere',
  'embed-v5': 'cohere',
  'rerank-multilingual': 'cohere',
  'rerank-v4': 'cohere',
  'north-mini-code': 'cohere',
  'ising-calibration': 'nvidia',
  'z-image': 'alibaba',
  'paddleocr-vl': 'baidu'
};

const UNBRANDED_NAMESPACE_PREFIXES = ['openrouter', 'stealth'];

function resolveCompactKey(value) {
  const compact = normalizeKey(value).replace(/-/g, '');
  if (!compact) return '';
  return COMPACT_ALIASES[compact] || '';
}

function resolveMultiTokenPrefix(value) {
  const bare = normalizeKey(value);
  if (!bare) return '';
  for (const [prefix, key] of Object.entries(MULTI_TOKEN_PREFIX_ALIASES)) {
    if (bare === prefix || bare.startsWith(prefix + '-')) return key;
  }
  return '';
}

function isUnbrandedNamespace(value) {
  const ns = namespaceOf(value);
  return ns ? UNBRANDED_NAMESPACE_PREFIXES.includes(ns) : false;
}

function detectSeriesKey(model) {
  const explicit = normalizeKey(model?.series);
  if (explicit) {
    const resolved = resolveCanonicalSeriesKey(explicit)
      || resolveMultiTokenPrefix(explicit)
      || resolveCompactKey(explicit);
    if (resolved) return resolved;
  }
  for (const raw of [model?.upstream_model_id, model?.name, model?.alias]) {
    if (isUnbrandedNamespace(raw)) return '';
  }
  for (const raw of [model?.upstream_model_id, model?.name, model?.alias]) {
    const fromNamespace = resolveNamespaceKey(raw);
    if (fromNamespace && SERIES_ALIASES[fromNamespace]) return fromNamespace;
  }
  for (const raw of [model?.upstream_model_id, model?.name, model?.alias]) {
    const resolved = resolveMultiTokenPrefix(raw);
    if (resolved) return resolved;
  }
  const candidates = [model?.upstream_model_id, model?.name, model?.alias]
    .flatMap(modelTokens);
  for (const token of candidates) {
    const resolved = resolveSeriesKey(token)
      || resolveSeriesKey(token.replace(/\d.*$/, ''))
      || resolveCompactKey(token);
    if (resolved) return resolved;
  }
  for (const raw of [model?.upstream_model_id, model?.name, model?.alias]) {
    const resolved = resolveCompactKey(raw);
    if (resolved) return resolved;
  }
  return '';
}

function isSupportedSeriesIconUrl(value) {
  const iconUrl = String(value ?? '').trim();
  if (!iconUrl || /[\\\u0000-\u001f\u007f]/.test(iconUrl)) return false;
  if (iconUrl.startsWith('/')) {
    if (iconUrl.startsWith('//')) return false;
    if (!/^\/icons\/[a-z0-9_./-]+$/i.test(iconUrl)) return false;
    return !iconUrl.split('/').some(segment => segment === '..' || segment === '.');
  }
  if (!/^https?:\/\//i.test(iconUrl)) return false;
  try {
    const parsed = new URL(iconUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname;
  } catch (_) {
    return false;
  }
}

function buildSeriesIndex(rows = []) {
  const index = new Map();
  const entries = (rows || []).map(row => {
    const name = String(row?.name ?? '').trim();
    const iconUrl = String(row?.icon_url ?? '').trim();
    if (!name || !isSupportedSeriesIconUrl(iconUrl)) return null;
    const normalized = normalizeKey(name);
    const resolved = resolveCanonicalSeriesKey(normalized) || resolveSeriesKey(normalized);
    return { name, iconUrl, normalized, resolved };
  }).filter(Boolean);

  // Register canonical series names before aliases so an alias shared by a
  // vendor family can never replace a dedicated series icon.
  for (const entry of entries) {
    if (!entry.normalized) continue;
    if (!index.has(entry.normalized)) index.set(entry.normalized, entry.iconUrl);
  }
  for (const entry of entries) {
    const keys = new Set([firstToken(entry.name), entry.resolved]);
    for (const alias of SERIES_ALIASES[entry.resolved] || []) keys.add(normalizeKey(alias));
    for (const key of keys) if (key && !index.has(key)) index.set(key, entry.iconUrl);
  }
  return index;
}

function lookupSeriesIcon(index, modelOrKey) {
  if (!index) return '';
  if (modelOrKey && typeof modelOrKey === 'object') {
    const explicitSeries = normalizeKey(modelOrKey.series);
    if (explicitSeries && index.has(explicitSeries)) return index.get(explicitSeries);
  }
  const key = typeof modelOrKey === 'string'
    ? (resolveCanonicalSeriesKey(modelOrKey) || detectSeriesKey({ upstream_model_id: modelOrKey }))
    : detectSeriesKey(modelOrKey);
  if (!key) return '';
  if (index.has(key)) return index.get(key);
  for (const alias of SERIES_ALIASES[key] || []) {
    const normalized = normalizeKey(alias);
    if (index.has(normalized)) return index.get(normalized);
  }
  return '';
}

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

function attachModelSeriesIcons(db, models, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return Promise.resolve(models);
  return runOptionalRead(db, async () => {
    const result = await db.query('SELECT name, icon_url FROM series');
    const index = buildSeriesIndex(result.rows || []);
    for (const model of models) {
      const existing = String(model.series_icon_url || '').trim();
      const iconUrl = lookupSeriesIcon(index, model) || existing;
      model.series_icon_url = isSupportedSeriesIconUrl(iconUrl) ? iconUrl : '';
    }
  }, options.inTransaction).then(() => models);
}

module.exports = {
  SERIES_ALIASES,
  NAMESPACE_ALIASES,
  MULTI_TOKEN_PREFIX_ALIASES,
  attachModelSeriesIcons,
  fillMissingModelSeries,
  detectSeriesKey,
  resolveCanonicalSeriesKey,
  buildSeriesIndex,
  lookupSeriesIcon,
  isSupportedSeriesIconUrl
};
