/* Shared model-series icon rules for server-side helpers and browser rendering. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ModelSeriesRules = factory();
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

// Series family aliases used to resolve model brand icons. Keep this list
// conservative: aggregator/stealth models without a public brand must not be
// mapped to an unrelated vendor.
const SERIES_ALIASES = {
  claude: ['claude', 'anthropic'],
  gpt: ['gpt', 'openai', 'o1', 'o3', 'o4', 'codex', 'davinci', 'babbage', 'whisper', 'tts', 'sora'],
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
  agnes: ['agnes', 'sapiens'],
  inferx: ['inferx', 'agents-a1']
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

function modelIdentityNames(model) {
  if (!model || typeof model !== 'object') return [];
  return [
    model.upstream_model_id,
    model.name,
    model.model_name,
    model.alias,
    model.model_alias,
    model.model,
    model.model_id
  ];
}

const NORMALIZE_CACHE_MAX = 16384;
const normalizeKeyCache = new Map();

function cacheSetBounded(cache, key, value, max = NORMALIZE_CACHE_MAX) {
  if (cache.size >= max) {
    const it = cache.keys();
    const drop = Math.floor(max / 8);
    for (let i = 0; i < drop; i++) {
      const next = it.next();
      if (next.done) break;
      cache.delete(next.value);
    }
  }
  cache.set(key, value);
  return value;
}

function normalizeKey(value) {
  const raw = String(value ?? '');
  const hit = normalizeKeyCache.get(raw);
  if (hit !== undefined) return hit;
  const result = stripModelPrefix(raw)
    .toLowerCase()
    .replace(/^[^/]+\//, '')
    .replace(/[:：].*$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return cacheSetBounded(normalizeKeyCache, raw, result);
}

const SERIES_CANONICAL_KEY_SET = new Set();
const SERIES_ALIAS_LOOKUP = new Map();
for (const [key, aliases] of Object.entries(SERIES_ALIASES)) {
  const normalizedKey = normalizeKey(key);
  SERIES_CANONICAL_KEY_SET.add(normalizedKey);
  if (normalizedKey && !SERIES_ALIAS_LOOKUP.has(normalizedKey)) SERIES_ALIAS_LOOKUP.set(normalizedKey, normalizedKey);
  for (const alias of aliases) {
    const aliasKey = normalizeKey(alias);
    if (aliasKey && !SERIES_ALIAS_LOOKUP.has(aliasKey)) SERIES_ALIAS_LOOKUP.set(aliasKey, normalizedKey);
  }
}

let DEDICATED_FAMILY_LOOKUP = null;
function dedicatedFamilyLookup() {
  if (!DEDICATED_FAMILY_LOOKUP) {
    const map = new Map();
    for (const [family, aliases] of Object.entries(DEDICATED_SERIES_FAMILIES)) {
      for (const candidate of [family, ...aliases.map(alias => normalizeKey(alias))]) {
        if (candidate && !map.has(candidate)) map.set(candidate, family);
      }
    }
    DEDICATED_FAMILY_LOOKUP = map;
  }
  return DEDICATED_FAMILY_LOOKUP;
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
  return SERIES_ALIAS_LOOKUP.get(normalized) || '';
}

function resolveCanonicalSeriesKey(value) {
  const normalized = normalizeKey(value);
  if (!normalized) return '';
  if (SERIES_CANONICAL_KEY_SET.has(normalized)) return normalized;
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

// Product families that have their own icon even when the vendor namespace or
// stored series points at the parent brand. Gemma is currently the only family
// that needs this override; keep it conservative so generic model names are
// never reassigned by substring matching.
const DEDICATED_SERIES_FAMILIES = {
  gemma: ['gemma']
};

const GENERIC_SERIES_ICON_URL = '/icons/series/generic-model.svg';
const ANONYMOUS_SERIES_ICON_URL = '/icons/series/anonymous-model.svg';
const DEFAULT_SERIES_ICON_ENTRIES = [
  ['InferX', '/icons/series/inferx.svg'],
  ['Claude', '/icons/series/claude.svg'],
  ['GPT', '/icons/series/gpt.svg'],
  ['Gemini', '/icons/series/gemini.svg'],
  ['DeepSeek', '/icons/series/deepseek.svg'],
  ['GLM', '/icons/series/glm.svg'],
  ['MiniMax', '/icons/series/minimax.svg'],
  ['Qwen', '/icons/series/qwen.svg'],
  ['Xiaomi Mimo', '/icons/series/xiaomi-mimo.svg'],
  ['hunyuan', '/icons/series/hunyuan.svg'],
  ['OpenCode', '/icons/series/opencode.svg'],
  ['CrewRouter', '/icons/series/crewrouter.png'],
  ['Grok', '/icons/series/grok.svg'],
  ['Gemma', '/icons/series/gemma.svg'],
  ['Kimi', '/icons/series/kimi.svg'],
  ['Meta', '/icons/series/meta.svg'],
  ['NVIDIA', '/icons/series/nvidia.svg'],
  ['Mistral', '/icons/series/mistral.svg'],
  ['Step', '/icons/series/stepfun.svg'],
  ['ByteDance', '/icons/series/bytedance.svg'],
  ['Baidu', '/icons/series/baidu.svg'],
  ['Alibaba', '/icons/series/alibaba.svg'],
  ['LongCat', '/icons/series/longcat.svg'],
  ['Perplexity', '/icons/series/perplexity.svg'],
  ['Midjourney', '/icons/series/midjourney.svg'],
  ['Cohere', '/icons/series/cohere.svg'],
  ['AI2', '/icons/series/ai2.svg'],
  ['Aion', '/icons/series/aion.svg'],
  ['Arcee', '/icons/series/arcee.svg'],
  ['AWS', '/icons/series/aws.svg'],
  ['BAAI', '/icons/series/baai.svg'],
  ['Baichuan', '/icons/series/baichuan.svg'],
  ['DBRX', '/icons/series/dbrx.svg'],
  ['DeepCogito', '/icons/series/deepcogito.svg'],
  ['Dots', '/icons/series/dots.svg'],
  ['ElevenLabs', '/icons/series/elevenlabs.ico'],
  ['Fastino', '/icons/series/fastino.png'],
  ['Fireworks', '/icons/series/fireworks.svg'],
  ['Flux', '/icons/series/flux.svg'],
  ['HappyHorse', '/icons/series/happyhorse.svg'],
  ['IBM', '/icons/series/ibm.svg'],
  ['Inception', '/icons/series/inception.svg'],
  ['Inference', '/icons/series/inference.svg'],
  ['InternLM', '/icons/series/internlm.svg'],
  ['Kling', '/icons/series/kling.svg'],
  ['Kolors', '/icons/series/kolors.svg'],
  ['Kwaipilot', '/icons/series/kwaipilot.svg'],
  ['Ling', '/icons/series/ling.svg'],
  ['Liquid', '/icons/series/liquid.svg'],
  ['Microsoft', '/icons/series/microsoft.svg'],
  ['Morph', '/icons/series/morph.svg'],
  ['Particle', '/icons/series/particle.png'],
  ['Perceptron', '/icons/series/perceptron.svg'],
  ['PixVerse', '/icons/series/pixverse.svg'],
  ['Poolside', '/icons/series/poolside.svg'],
  ['Prism', '/icons/series/prism.png'],
  ['Reflection', '/icons/series/reflection.svg'],
  ['Reka', '/icons/series/reka.svg'],
  ['Relace', '/icons/series/relace.svg'],
  ['Sakana', '/icons/series/sakana.svg'],
  ['ScaleDown', '/icons/series/scaledown.png'],
  ['SenseNova', '/icons/series/sensenova.svg'],
  ['Snowflake', '/icons/series/snowflake.svg'],
  ['Spark', '/icons/series/spark.svg'],
  ['SubQ', '/icons/series/subq.svg'],
  ['Suno', '/icons/series/suno.svg'],
  ['Thinking Machines', '/icons/series/thinkingmachines.png'],
  ['TypeSafe', '/icons/series/typesafe.svg'],
  ['Upstage', '/icons/series/upstage.svg'],
  ['Vidu', '/icons/series/vidu.svg'],
  ['Motif', '/icons/series/motif.png'],
  ['RadixArk', '/icons/series/radixark.png'],
  ['Recursive', '/icons/series/recursive.png'],
  ['Ricursive', '/icons/series/ricursiveai.png'],
  ['NeoHorse', '/icons/series/neohorse.png'],
  ['KT', '/icons/series/kt.ico'],
  ['XingChen', '/icons/series/xingchen.png'],
  ['Moondream', '/icons/series/moondream.png'],
  ['Nex', '/icons/series/nex.svg'],
  ['BigCode', '/icons/series/bigcode.svg'],
  ['NetEase Youdao', '/icons/series/netease.png'],
  ['Writer', '/icons/series/writer.png'],
  ['TeleAI', '/icons/series/teleai.ico'],
  ['Mancer', '/icons/series/mancer.svg'],
  ['Unbiased', '/icons/series/unbiased.svg'],
  ['Apodex', '/icons/series/apodex.png'],
  ['Elorian', '/icons/series/elorian.svg'],
  ['FunAudioLLM', '/icons/series/funaudio.png'],
  ['Sao10K', '/icons/series/sao10k.png'],
  ['TheDrummer', '/icons/series/thedrummer.png'],
  ['MiniCPM', '/icons/series/minicpm.svg'],
  ['Agnes', '/icons/series/agnes.svg']
];
const PLATFORM_SERIES_ICON_RULES = [
  {
    iconUrl: '/icons/series/openlux.svg',
    providerNames: ['openlux'],
    providerHosts: ['openlux.ai']
  },
  {
    iconUrl: '/icons/series/astrdark.png',
    providerNames: ['astrdark', 'https://api.astrdark.cyou'],
    providerHosts: ['astrdark.cyou']
  },
  {
    iconUrl: '/icons/series/xiaorongtech.svg',
    providerNames: ['xiaorongtech'],
    providerHosts: ['xiaorongtech.com']
  },
  {
    iconUrl: '/icons/series/hcnsec.png',
    providerNames: ['新疆幻城', '新疆幻城网安科技公益大模型', 'hcnsec'],
    providerHosts: ['iamhc.cn', 'hcnsec.cn']
  },
  {
    iconUrl: '/icons/series/laolibuhuifei.ico',
    providerNames: ['狼小嗷', 'laolibuhuifei'],
    providerHosts: ['laolibuhuifei.com']
  },
  {
    iconUrl: '/icons/series/inferx.svg',
    providerNames: ['inferx'],
    providerHosts: ['inferx.ai']
  },
  {
    iconUrl: '/icons/series/opencode.svg',
    providerNames: ['opencode go', 'opencode'],
    namespaces: ['opencode'],
    providerHosts: ['opencode.ai']
  },
  {
    iconUrl: '/icons/series/openrouter.png',
    providerNames: ['openrouter'],
    namespaces: ['openrouter'],
    providerHosts: ['openrouter.ai']
  },
  {
    iconUrl: '/icons/series/freeai.svg',
    providerNames: ['freeai.com', 'freeai'],
    providerHosts: ['freeai.com']
  },
  {
    iconUrl: '/icons/series/token-rhythm.png',
    providerNames: ['基元律动', 'token rhythm', 'tokenrhythm'],
    providerHosts: ['tokenrhythm.studio']
  }
];

function normalizePlatformIdentity(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

function providerHostOf(value) {
  const normalized = normalizePlatformIdentity(value);
  if (!normalized) return '';
  try {
    const candidate = /^https?:\/\//i.test(String(value).trim())
      ? new URL(String(value).trim())
      : new URL(`https://${normalized}`);
    return candidate.hostname.toLowerCase().replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}

function resolvePlatformSeriesIcon(model) {
  if (!model || typeof model !== 'object') return '';
  const providerValues = [model.provider_name, model.provider].map(normalizePlatformIdentity).filter(Boolean);
  if (providerValues.some(value => value.includes('xiaorongtech'))) return '/icons/series/xiaorongtech.svg';
  const qualifiedNames = modelIdentityNames(model)
    .map(namespaceOf)
    .filter(Boolean);
  // Stealth models publish no stable brand, even through an aggregator.
  if (qualifiedNames.includes('stealth')) return ANONYMOUS_SERIES_ICON_URL;

  const workspaceNamespaces = modelIdentityNames(model)
    .map(namespaceOf)
    .filter(Boolean);
  const providerNames = [model.provider_name, model.provider]
    .map(normalizePlatformIdentity)
    .filter(Boolean);
  const providerHosts = [model.provider_base_url, model.base_url]
    .map(providerHostOf)
    .filter(Boolean);

  for (const rule of PLATFORM_SERIES_ICON_RULES) {
    if ((rule.namespaces || []).some(namespace => workspaceNamespaces.includes(namespace))) return rule.iconUrl;
    if (rule.providerNames?.some(name => name === 'xiaorongtech') && providerNames.some(name => name.includes('xiaorongtech'))) return rule.iconUrl;
    if (rule.providerNames?.some(name => name === 'xiaorongtech') && providerHosts.some(host => host === 'xiaorongtech.com' || host.endsWith('.xiaorongtech.com'))) return rule.iconUrl;
    if (providerNames.some(name => rule.providerNames.includes(name))) return rule.iconUrl;
    if (providerHosts.some(host => rule.providerHosts.some(expected => host === expected || host.endsWith(`.${expected}`)))) {
      return rule.iconUrl;
    }
  }
  return GENERIC_SERIES_ICON_URL;
}

function isStealthModel(model) {
  if (!model || typeof model !== 'object') return false;
  return modelIdentityNames(model)
    .some(value => namespaceOf(value) === 'stealth');
}

function isOpenCodeDirectoryModel(model) {
  if (!model || typeof model !== 'object') return false;
  const names = modelIdentityNames(model).map(normalizeKey);
  return ['cat-jam-free', 'exo-free', 'fledge-alpha-free', 'space-bunny-free'].some(name => names.includes(name));
}

function hasExplicitPlatformIcon(model) {
  if (!model || typeof model !== 'object') return false;
  const qualified = modelIdentityNames(model)
    .flatMap(value => {
      const ns = namespaceOf(value);
      return ns ? [ns] : [];
    });
  if (qualified.some(ns => UNBRANDED_NAMESPACE_PREFIXES.includes(ns))) return true;
  const names = [model.provider_name, model.provider].map(normalizePlatformIdentity).filter(Boolean);
  const hosts = [model.provider_base_url, model.base_url].map(providerHostOf).filter(Boolean);
  return PLATFORM_SERIES_ICON_RULES.some(rule =>
    (rule.namespaces || []).some(ns => qualified.includes(ns))
    || (rule.providerNames || []).some(name => names.includes(name) || (name === 'xiaorongtech' && names.some(value => value.includes(name))))
    || (rule.providerHosts || []).some(expected => hosts.some(host => host === expected || host.endsWith(`.${expected}`)))
  );
}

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

function detectDedicatedSeriesKey(model) {
  if (!model || typeof model !== 'object' || isStealthModel(model)) return '';
  const lookup = dedicatedFamilyLookup();
  const candidates = [
    model.series,
    model.model_series,
    ...modelIdentityNames(model)
  ];
  for (const raw of candidates) {
    const normalized = normalizeKey(raw);
    if (!normalized) continue;
    const direct = lookup.get(normalized);
    if (direct) return direct;
    for (const token of modelTokens(raw)) {
      const matched = lookup.get(token);
      if (matched) return matched;
    }
  }
  return '';
}

const DETECT_SERIES_CACHE_MAX = 16384;
const detectSeriesKeyCache = new Map();

function computeSeriesKey(model) {
  const names = modelIdentityNames(model);
  const dedicated = detectDedicatedSeriesKey(model);
  if (dedicated) return dedicated;
  for (const raw of names) {
    if (isUnbrandedNamespace(raw)) return '';
  }
  const explicit = normalizeKey(model?.series || model?.model_series);
  if (explicit) {
    const resolved = resolveCanonicalSeriesKey(explicit)
      || resolveMultiTokenPrefix(explicit)
      || resolveCompactKey(explicit);
    if (resolved) return resolved;
  }
  for (const raw of names) {
    const fromNamespace = resolveNamespaceKey(raw);
    if (fromNamespace && SERIES_ALIASES[fromNamespace]) return fromNamespace;
  }
  for (const raw of names) {
    const resolved = resolveMultiTokenPrefix(raw);
    if (resolved) return resolved;
  }
  const candidates = names
    .flatMap(modelTokens);
  for (const token of candidates) {
    const resolved = resolveSeriesKey(token)
      || resolveSeriesKey(token.replace(/\d.*$/, ''))
      || resolveCompactKey(token);
    if (resolved) return resolved;
  }
  for (const raw of names) {
    const resolved = resolveCompactKey(raw);
    if (resolved) return resolved;
  }
  return '';
}

function detectSeriesKey(model) {
  if (!model || typeof model !== 'object') return computeSeriesKey(model);
  const signature = JSON.stringify([
    model.series ?? null, model.model_series ?? null,
    ...modelIdentityNames(model)
  ]);
  const hit = detectSeriesKeyCache.get(signature);
  if (hit !== undefined) return hit;
  return cacheSetBounded(detectSeriesKeyCache, signature, computeSeriesKey(model), DETECT_SERIES_CACHE_MAX);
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

const DEFAULT_SERIES_ICON_INDEX = buildSeriesIndex(
  DEFAULT_SERIES_ICON_ENTRIES.map(([name, icon_url]) => ({ name, icon_url }))
);

function resolveSeriesIndex(option) {
  if (option instanceof Map) return option;
  if (Array.isArray(option)) return buildSeriesIndex(option);
  return null;
}

function mergeSeriesIndexes(...indexes) {
  const merged = new Map();
  for (const index of indexes) {
    if (!(index instanceof Map)) continue;
    for (const [key, value] of index) merged.set(key, value);
  }
  return merged;
}

function lookupSeriesIcon(index, modelOrKey) {
  if (!index) return '';
  if (modelOrKey && typeof modelOrKey === 'object') {
    const modelKey = detectSeriesKey(modelOrKey);
    if (modelKey && index.has(modelKey)) return index.get(modelKey);
    const explicit = normalizeKey(modelOrKey.series || modelOrKey.model_series);
    const explicitKey = explicit
      ? (resolveCanonicalSeriesKey(explicit) || resolveMultiTokenPrefix(explicit) || resolveCompactKey(explicit))
      : '';
    if (explicitKey && index.has(explicitKey)) return index.get(explicitKey);
    for (const key of [explicit, explicitKey]) {
      for (const alias of SERIES_ALIASES[key] || []) {
        const normalizedAlias = normalizeKey(alias);
        if (index.has(normalizedAlias)) return index.get(normalizedAlias);
      }
    }
    return '';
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

function resolveModelSeriesIcon(model, options = {}) {
  if (!model || typeof model !== 'object') return GENERIC_SERIES_ICON_URL;
  if (isStealthModel(model)) return ANONYMOUS_SERIES_ICON_URL;
  if (isOpenCodeDirectoryModel(model)) return '/icons/series/opencode.svg';
  if (modelIdentityNames(model).some(value => normalizeKey(value) === 'agents-a1')) return '/icons/series/inferx.svg';

  const providedIndex = resolveSeriesIndex(options.seriesIndex ?? options.seriesRows);
  const seriesIndex = providedIndex
    ? mergeSeriesIndexes(DEFAULT_SERIES_ICON_INDEX, providedIndex)
    : DEFAULT_SERIES_ICON_INDEX;
  const seriesIcon = lookupSeriesIcon(seriesIndex, model);
  if (seriesIcon) return seriesIcon;

  const explicit = [
    model.series_icon_url,
    model.model_series_icon_url,
    model.seriesIconUrl,
    model.modelSeriesIconUrl,
    model.current_model_series_icon_url,
    options.fallbackIconUrl
  ]
    .map(candidate => String(candidate ?? '').trim())
    .find(candidate => candidate && isSupportedSeriesIconUrl(candidate) && candidate !== GENERIC_SERIES_ICON_URL)
    || '';
  if (explicit) return explicit;

  const platformIcon = hasExplicitPlatformIcon(model) ? resolvePlatformSeriesIcon(model) : '';
  if (isSupportedSeriesIconUrl(platformIcon) && platformIcon !== GENERIC_SERIES_ICON_URL) return platformIcon;

  const modelIcon = model.model_icon_url || model.current_model_icon_url || model.icon_url;
  if (isSupportedSeriesIconUrl(modelIcon)) return String(modelIcon).trim();
  return GENERIC_SERIES_ICON_URL;
}


  return { SERIES_ALIASES, NAMESPACE_ALIASES, COMPACT_ALIASES, MULTI_TOKEN_PREFIX_ALIASES, UNBRANDED_NAMESPACE_PREFIXES, DEDICATED_SERIES_FAMILIES, GENERIC_SERIES_ICON_URL, ANONYMOUS_SERIES_ICON_URL, DEFAULT_SERIES_ICON_ENTRIES, DEFAULT_SERIES_ICON_INDEX, PLATFORM_SERIES_ICON_RULES, stripModelPrefix, namespaceOf, modelIdentityNames, normalizeKey, firstToken, modelTokens, resolveSeriesKey, resolveCanonicalSeriesKey, resolveNamespaceKey, resolveCompactKey, resolveMultiTokenPrefix, isUnbrandedNamespace, detectDedicatedSeriesKey, detectSeriesKey, isSupportedSeriesIconUrl, buildSeriesIndex, resolveSeriesIndex, mergeSeriesIndexes, lookupSeriesIcon, normalizePlatformIdentity, providerHostOf, resolvePlatformSeriesIcon, isStealthModel, hasExplicitPlatformIcon, resolveModelSeriesIcon };
});
