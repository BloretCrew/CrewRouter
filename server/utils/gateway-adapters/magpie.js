'use strict';

// Magpie 网关适配器：探测 /api/hello，拉取聊天与媒体模型目录并归一化。
const proxyPool = require('../../proxy-pool');
const { validateProviderUrl } = require('../url-validator');

const CHAT_PATH = '/v1/models';
const MEDIA_PATH = '/v1/models?kind=image,video,embedding,rerank,speech,transcription';
const HELLO_PATH = '/api/hello';
const MEDIA_KINDS = new Set(['image', 'video', 'embedding', 'rerank', 'speech', 'transcription']);
const ALL_KINDS = new Set(['chat', ...MEDIA_KINDS]);

function normalizeRootUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('请填写网关地址');
  let url;
  try { url = new URL(text); } catch { throw new Error('网关地址格式无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('网关地址必须是不带凭据、查询或片段的 HTTP(S) 地址');
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (url.pathname === '/') url.pathname = '';
  return url.toString().replace(/\/+$/, '');
}

function authHeaders(gateway, extra = {}) {
  const key = String(gateway?.api_key || '').trim();
  return {
    Accept: 'application/json',
    'User-Agent': 'crewrouter-gateway/1.0',
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
    ...extra,
  };
}

async function getJson(gateway, path, headers = {}) {
  const root = normalizeRootUrl(gateway.base_url);
  const target = `${root}${path}`;
  const checked = await validateProviderUrl(target);
  if (!checked.ok) {
    throw new Error(`网关地址安全校验失败: ${checked.error}。如需访问本机或内网地址，请在「系统设置 → 私有上游地址」中添加该 origin`);
  }
  let response;
  try {
    response = await proxyPool.pinnedFetchValidated(checked, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15000),
      redirect: 'manual',
    });
  } catch (error) {
    throw new Error(`无法连接网关: ${error.message}`);
  }
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch {
    throw new Error(`网关响应不是 JSON（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    const detail = data && (data.error?.message || data.error || data.message);
    throw new Error(`网关请求失败（HTTP ${response.status}）${typeof detail === 'string' && detail ? `: ${detail}` : ''}`);
  }
  return data;
}

async function probe(gateway) {
  const data = await getJson(gateway, HELLO_PATH, authHeaders(gateway));
  if (!data || String(data.name || '').toLowerCase() !== 'magpie') {
    throw new Error('目标地址不是 Magpie 网关（/api/hello 未返回 magpie）');
  }
  return { ok: true, type: 'magpie', version: data.version ? String(data.version) : '' };
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizePrice(raw) {
  const price = raw?.magpie_price && typeof raw.magpie_price === 'object' ? raw.magpie_price : null;
  if (price) {
    const input = numberOrNull(price.input);
    const output = numberOrNull(price.output);
    const cachedRead = numberOrNull(price.cache_read);
    if (input != null || output != null || cachedRead != null) {
      return { input, output, cached_read: cachedRead };
    }
  }
  const pricing = raw?.pricing && typeof raw.pricing === 'object' ? raw.pricing : null;
  if (pricing) {
    const perMillion = value => {
      const n = numberOrNull(value);
      return n == null ? null : Math.round(n * 1e6 * 1e6) / 1e6;
    };
    const input = perMillion(pricing.prompt);
    const output = perMillion(pricing.completion);
    const cachedRead = perMillion(pricing.input_cache_read);
    if (input != null || output != null || cachedRead != null) {
      return { input, output, cached_read: cachedRead };
    }
  }
  return null;
}

function normalizeEntry(raw, source) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 200 || /[\x00-\x1f\x7f]/.test(id)) return null;
  const isGroup = id.startsWith('group/') || id.startsWith('auto/');
  const rawKind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : '';
  const modelKind = source === 'media'
    ? (MEDIA_KINDS.has(rawKind) ? rawKind : '')
    : (ALL_KINDS.has(rawKind) ? rawKind : 'chat');
  if (source === 'media' && !modelKind) return null;
  const upstreamProvider = isGroup ? 'group' : (String(raw.owned_by || '').trim() || id.split('/')[0] || 'unknown');
  const name = String(raw.display_name || raw.magpie_label || id).trim().slice(0, 255) || id;
  const modalitiesInput = Array.isArray(raw.modalities?.input) ? raw.modalities.input.map(String) : null;
  const supportsImages = modalitiesInput ? modalitiesInput.some(m => m.toLowerCase() === 'image') : null;
  const nativeEndpoints = Array.isArray(raw.native_endpoints) ? raw.native_endpoints.map(String).slice(0, 20) : [];
  const contextLength = numberOrNull(raw.context_window ?? raw.context_length ?? raw.max_input_tokens);
  const maxOutputTokens = numberOrNull(raw.max_output_tokens);
  return {
    upstream_provider: upstreamProvider,
    kind: isGroup ? 'group' : 'provider',
    upstream_model_id: id,
    name,
    model_kind: modelKind,
    reasoning: typeof raw.reasoning === 'boolean' ? raw.reasoning : null,
    supports_images: supportsImages,
    context_length: contextLength,
    max_output_tokens: maxOutputTokens,
    price_usd_per_million: normalizePrice(raw),
    native_endpoints: nativeEndpoints,
    provider_label: isGroup ? '' : (typeof raw.magpie_by === 'string' && raw.magpie_by && raw.magpie_by !== 'routing group' ? raw.magpie_by.slice(0, 120) : ''),
  };
}

function defaultOptions(options = {}) {
  return {
    include_chat: options.include_chat !== false,
    include_media: options.include_media !== false,
    include_groups: options.include_groups !== false,
  };
}

function filterEntries(entries, options) {
  const opts = defaultOptions(options);
  return entries.filter(entry => {
    if (entry.kind === 'group') return opts.include_groups;
    if (entry.model_kind !== 'chat') return opts.include_media;
    return opts.include_chat;
  });
}

async function fetchCatalog(gateway) {
  const opts = defaultOptions(gateway.options || {});
  const headers = authHeaders(gateway, {
    'X-Magpie-Drawers': '1',
    'X-Magpie-Prices': '1',
    'X-Magpie-Videomakers': '1',
    'X-Magpie-Serving': '1',
  });
  const merged = new Map();
  let anyOk = false;
  let lastError = null;

  const load = async (path, source) => {
    if (source === 'chat' && !opts.include_chat && !opts.include_groups) return;
    if (source === 'media' && !opts.include_media) return;
    try {
      const data = await getJson(gateway, path, headers);
      const list = Array.isArray(data?.data) ? data.data : null;
      if (!list) throw new Error('网关模型列表响应缺少 data');
      anyOk = true;
      for (const raw of list) {
        const entry = normalizeEntry(raw, source);
        if (!entry) continue;
        if (merged.has(entry.upstream_model_id)) continue;
        merged.set(entry.upstream_model_id, entry);
      }
    } catch (error) {
      lastError = error;
    }
  };

  if (opts.include_chat || opts.include_groups) await load(CHAT_PATH, 'chat');
  if (opts.include_media) await load(MEDIA_PATH, 'media');
  if (!anyOk) throw lastError || new Error('拉取网关模型列表失败');
  const entries = filterEntries([...merged.values()], opts);
  if (entries.length === 0) throw new Error('网关没有可用模型（请检查纳入范围或上游配置）');
  return entries;
}

function buildChildEndpoints(root) {
  return [
    { url: root, format: 'responses', enabled: true, label: 'Responses' },
    { url: root, format: 'anthropic', enabled: true, label: 'Anthropic' },
    { url: root, format: 'gemini', enabled: true, label: 'Gemini' },
  ];
}

function buildChildDefaults(gateway) {
  const root = normalizeRootUrl(gateway.base_url);
  return {
    base_url: root,
    format: 'openai',
    endpoints: buildChildEndpoints(root),
  };
}

module.exports = {
  type: 'magpie',
  label: 'Magpie',
  normalizeRootUrl,
  probe,
  fetchCatalog,
  buildChildDefaults,
  normalizeEntry,
  normalizePrice,
  defaultOptions,
  filterEntries,
  MEDIA_KINDS,
};
