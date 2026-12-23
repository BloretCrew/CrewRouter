'use strict';

// 路由组的意图分类器：用一个很短的请求让所选分类器模型判断用户本轮消息属于哪个意图。
// 失败放行（fail-open）：任何异常/超时都返回空意图，由调用方按默认顺序路由。
// 需要与网关内其他内部调用一样记录（request_type = 'shortcut_classifier'）。

const crypto = require('crypto');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { getPrimaryApiKey, buildKeyAttemptOrder } = require('./provider-keys');
const { cleanBaseUrl, upstreamUrl, validateProviderUrl } = require('./url-validator');
const { buildAuthHeaders } = require('./request-policy');
const proxyPool = require('../proxy-pool');
const { extractAttribution } = require('./attribution');
const { normalizeUsageTokens } = require('./token-normalize');

const CLASSIFY_TIMEOUT_MS = 6000;

const cache = new Map(); // key → { intent, expires }
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX = 500;

function cacheKey(modelId, intents, text) {
  const h = crypto.createHash('sha1').update(`${modelId}\n${intents.join('\n')}\n${text}`).digest('hex');
  return h;
}

function getCached(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) { cache.delete(key); return null; }
  return hit.intent;
}

function setCached(key, intent) {
  cache.delete(key);
  cache.set(key, { intent, expires: Date.now() + CACHE_TTL_MS });
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function buildPrompt(intents, userText) {
  const list = intents.map((intent, i) => `${i + 1}. ${intent}`).join('\n');
  return [
    'You classify the user\'s message into exactly one of these kinds:',
    list,
    '',
    'Answer with only the number of the kind that fits best. If none fits well, answer 0.',
    '',
    'User message:',
    String(userText || '').slice(0, 4000),
  ].join('\n');
}

function parseAnswer(text, intents) {
  const raw = String(text || '').trim();
  const m = /\b(\d+)\b/.exec(raw);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= intents.length) return intents[n - 1];
    return '';
  }
  const low = raw.toLowerCase();
  for (const intent of intents) {
    if (low.includes(intent.toLowerCase())) return intent;
  }
  return '';
}

function upstreamRequestFor(format, upstreamModel, prompt) {
  if (format === 'anthropic') {
    return {
      url: '/messages',
      body: {
        model: upstreamModel,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 16,
        stream: false,
      },
      parse(data) {
        const blocks = Array.isArray(data?.content) ? data.content : [];
        return blocks.map(b => b?.text || '').join('');
      },
    };
  }
  if (format === 'responses') {
    return {
      url: '/responses',
      body: {
        model: upstreamModel,
        input: prompt,
        max_output_tokens: 64,
        stream: false,
      },
      parse(data) {
        if (typeof data?.output_text === 'string') return data.output_text;
        const items = Array.isArray(data?.output) ? data.output : [];
        return items.flatMap(item => Array.isArray(item?.content) ? item.content : [])
          .map(part => part?.text || '').join('');
      },
    };
  }
  if (format === 'gemini') {
    const modelPath = String(upstreamModel || '').split('/').map(encodeURIComponent).join('/');
    return {
      url: `/models/${modelPath}:generateContent`,
      urlBase: '/v1beta',
      body: {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 16 },
      },
      parse(data) {
        const parts = data?.candidates?.[0]?.content?.parts || [];
        return parts.filter(part => !part.thought).map(part => part.text || '').join('');
      },
    };
  }
  return {
    url: '/chat/completions',
    body: {
      model: upstreamModel,
      messages: [
        { role: 'system', content: 'You are a terse classifier. Reply with a single number only.' },
        { role: 'user', content: prompt },
      ],
      max_tokens: 16,
      stream: false,
    },
    parse(data) {
      return data?.choices?.[0]?.message?.content || '';
    },
  };
}

async function loadModelAndProvider(db, modelId) {
  const r = await db.query(
    `SELECT m.id, m.name, m.upstream_model_id, m.enabled AS model_enabled,
            p.id AS provider_id, p.name AS provider_name, p.enabled AS provider_enabled,
            p.base_url, p.api_key, p.api_keys, p.api_key_select_mode, p.format, p.key_mode
       FROM models m JOIN providers p ON p.id = m.provider
      WHERE m.id = $1`,
    [modelId]
  );
  return r.rows[0] || null;
}

/**
 * 调用分类器模型返回意图（找不到/失败返回 ''）。
 * @param {object} group 路由组对象
 * @param {string[]} intents 意图清单
 * @param {string} userText 用户本轮消息
 * @param {object} opts { db, apiKeyId, userId, groupMeta }
 */
async function classifyIntent(group, intents, userText, opts = {}) {
  const db = opts.db || pool;
  if (!intents || intents.length === 0) return { intent: '', classifier: '' };
  const classifierId = String(group.classifier || '').trim();
  if (!classifierId) return { intent: '', classifier: '' };
  const key = cacheKey(classifierId, intents, userText);
  const cachedIntent = getCached(key);
  if (cachedIntent !== null) return { intent: cachedIntent, classifier: classifierId, cached: true };

  if (intents.length === 1 && userText) {
    // 只有一个意图时无需调用模型：任何意图都匹配它
    setCached(key, intents[0]);
    return { intent: intents[0], classifier: classifierId };
  }

  const model = await loadModelAndProvider(db, classifierId);
  if (!model || model.model_enabled === false || model.provider_enabled === false || !model.base_url) {
    return { intent: '', classifier: classifierId };
  }
  const format = String(model.format || 'openai').toLowerCase();
  const upstreamModel = model.upstream_model_id || model.id;
  const prompt = buildPrompt(intents, userText);
  const spec = upstreamRequestFor(format, upstreamModel, prompt);
  const url = upstreamUrl(cleanBaseUrl(model.base_url), spec.url, spec.urlBase);
  const urlCheck = await validateProviderUrl(url);
  if (!urlCheck.ok) return { intent: '', classifier: classifierId };

  const keys = buildKeyAttemptOrder(model);
  const apiKey = keys[0] || getPrimaryApiKey(model) || model.api_key || '';
  const headers = {
    'Content-Type': 'application/json',
    ...buildAuthHeaders(format, apiKey, model),
  };
  const bodyText = JSON.stringify(spec.body);
  const start = Date.now();
  let data = null;
  try {
    const proxyInfo = await proxyPool.getProxyAgent(model).catch(() => null);
    const response = await proxyPool.proxyFetch(urlCheck.url.toString(), {
      method: 'POST',
      headers,
      body: bodyText,
      agent: proxyInfo?.agent,
      signal: AbortSignal.timeout(CLASSIFY_TIMEOUT_MS),
      requestContext: { upstreamAttempts: 0, requestId: crypto.randomUUID(), purpose: 'shortcut_classifier' },
    });
    if (response.ok) {
      data = await response.json();
    } else {
      Logger.warn(`[Shortcut] 分类器返回 ${response.status}: ${model.provider_name}(${model.provider_id})`);
    }
  } catch (error) {
    Logger.warn(`[Shortcut] 分类器调用失败: ${error.message}`);
  }
  const latency = Date.now() - start;
  const content = data ? spec.parse(data) : '';
  const intent = parseAnswer(content, intents);
  if (intent) setCached(key, intent);
  try {
    await recordClassifierUsage({ db, model, format, data, content, latency, opts });
  } catch (error) {
    Logger.warn(`[快捷指令分类器] 记录用量失败: ${error.message}`);
  }
  return { intent, classifier: classifierId, userText };
}

async function recordClassifierUsage({ db, model, format, data, content, latency, opts }) {
  if (!opts.userId) return;
  const usage = data?.usageMetadata || data?.usage || {};
  const effectiveFormat = data?.usageMetadata ? 'gemini' : format;
  const normalized = normalizeUsageTokens(usage, effectiveFormat);
  const promptTokens = normalized.promptTokens;
  const completionTokens = normalized.completionTokens;
  await db.query(
    `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
       cached_tokens, provider_id, request_type, latency_ms, request_source, response, plugin_meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'shortcut_classifier', $9, 'internal', $10, $11::jsonb)`,
    [
      opts.userId,
      model.id,
      opts.apiKeyId || null,
      promptTokens + completionTokens,
      promptTokens,
      completionTokens,
      normalized.cachedTokens,
      model.provider_id,
      latency,
      String(content || '').slice(0, 500),
      JSON.stringify({ shortcut: { shortcut_id: opts.groupMeta?.groupId || '', action_id: opts.groupMeta?.actionId || '', classifier: model.id, kind: 'classifier' } }),
    ]
  ).catch(() => {});
}

function clearClassifierCache() {
  cache.clear();
}

module.exports = {
  classifyIntent,
  buildPrompt,
  parseAnswer,
  clearClassifierCache,
};
