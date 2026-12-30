'use strict';

const { upstreamUrl, validateUrl } = require('./url-validator');
const { normalizeUsageTokens } = require('./token-normalize');
const MAX_BODY = 256 * 1024;
const REJECT_STATUSES = [400, 401, 403, 404, 405, 413, 415, 422, 429];

function retryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

function markedError(message, retryable) {
  const error = new Error(message);
  error.retryable = retryable;
  return error;
}

function requestSpec(target, prompt, key, options = {}) {
  const format = target.protocol;
  const provider = options.provider || null;
  const headers = { 'Content-Type': 'application/json' };
  let path;
  let body;
  let version;
  if (!['openai', 'anthropic', 'responses', 'gemini'].includes(format)) {
    let pluginFormat = null;
    try { pluginFormat = require('./provider-extension-registry').getFormat(format); } catch (_) { pluginFormat = null; }
    if (pluginFormat) {
      const fakeProvider = { ...(provider || {}), base_url: provider?.base_url || target.base_url || '', api_key: key };
      let builtUrl = '';
      if (typeof pluginFormat.buildUrl === 'function') {
        const built = pluginFormat.buildUrl(fakeProvider, target.upstream_model_id, { stream: false });
        builtUrl = typeof built === 'string' ? built : (built?.url || '');
      }
      const base = String(fakeProvider.base_url || '').replace(/\/+$/, '');
      if (builtUrl && base && builtUrl.startsWith(base)) path = builtUrl.slice(base.length) || '/';
      else path = builtUrl || '/';
      body = typeof pluginFormat.encodeRequest === 'function'
        ? pluginFormat.encodeRequest({ model: target.upstream_model_id, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], maxTokens: target.max_output_tokens, stream: false }, { stream: false, provider: fakeProvider })
        : body;
      if (typeof pluginFormat.authHeaders === 'function') {
        const auth = pluginFormat.authHeaders(fakeProvider);
        if (auth && typeof auth === 'object' && !Array.isArray(auth)) Object.assign(headers, auth);
      } else {
        headers.Authorization = `Bearer ${key}`;
      }
      return { path, headers, body: body || {}, version: undefined };
    }
  }
  if (format === 'anthropic') {
    path = '/messages';
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    body = { model: target.upstream_model_id, messages: [{ role: 'user', content: prompt }], max_tokens: target.max_output_tokens, stream: false };
  } else if (format === 'gemini') {
    headers['x-goog-api-key'] = key;
    path = `/models/${String(target.upstream_model_id || '').split('/').map(encodeURIComponent).join('/')}:generateContent`;
    version = '/v1beta';
    body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: target.max_output_tokens }
    };
  } else {
    headers.Authorization = `Bearer ${key}`;
    path = format === 'responses' ? '/responses' : '/chat/completions';
    body = format === 'responses'
      ? { model: target.upstream_model_id, input: prompt, max_output_tokens: target.max_output_tokens, stream: false }
      : { model: target.upstream_model_id, messages: [{ role: 'user', content: prompt }], max_tokens: target.max_output_tokens, stream: false };
  }
  return { path, headers, body, version };
}

function responseModel(value, secrets = []) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > 128 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$/.test(name)
      || /(?:sk-|bearer|api[_-]?key|token|secret|password)/i.test(name)
      || secrets.some(secret => typeof secret === 'string' && secret && name.includes(secret))) return null;
  return name;
}

function pluginParseResponse(data, format, secrets = [], provider = null, target = null) {
  let pluginFormat = null;
  try { pluginFormat = require('./provider-extension-registry').getFormat(format); } catch (_) { pluginFormat = null; }
  if (!pluginFormat || typeof pluginFormat.decodeResponse !== 'function') return null;
  try {
    const decoded = pluginFormat.decodeResponse(data, { provider });
    const text = typeof decoded?.content === 'string' ? decoded.content
      : (decoded?.choices?.[0]?.message?.content ?? '');
    let usage = null;
    if (decoded?.usage && typeof decoded.usage === 'object') {
      const prompt = decoded.usage.prompt_tokens ?? decoded.usage.input_tokens;
      const completion = decoded.usage.completion_tokens ?? decoded.usage.output_tokens;
      if (Number.isSafeInteger(prompt) && prompt >= 0 && Number.isSafeInteger(completion) && completion >= 0) {
        const normalized = normalizeUsageTokens(decoded.usage, 'openai');
        if ([normalized.promptTokens, normalized.completionTokens, normalized.cachedTokens].every(v => Number.isSafeInteger(v) && v >= 0 && v <= 10000000)) usage = normalized;
      }
    }
    return {
      text: typeof text === 'string' ? text : '',
      usage,
      error: typeof decoded?.error === 'string' ? decoded.error : null,
      response_model: responseModel(decoded?.model ?? data?.model, secrets),
    };
  } catch (_) {
    return null;
  }
}

function parseResponse(data, format, secrets = []) {
  if (!['openai', 'anthropic', 'responses', 'gemini'].includes(format)) {
    const pluginParsed = pluginParseResponse(data, format, secrets);
    if (pluginParsed) return pluginParsed;
  }
  const text = format === 'anthropic' ? (data.content || []).map(item => item.text || '').join('')
    : format === 'responses' ? (data.output_text || (data.output || []).flatMap(item => item.content || []).map(item => item.text || '').join(''))
      : format === 'gemini' ? (data.candidates?.[0]?.content?.parts || []).filter(part => !part.thought).map(part => part.text || '').join('')
        : data.choices?.[0]?.message?.content;
  let usage = null;
  const usageSource = format === 'gemini' ? data.usageMetadata : data.usage;
  if (usageSource && typeof usageSource === 'object') {
    if (format === 'gemini') {
      if (usageSource.promptTokenCount != null) {
        try {
          const normalized = normalizeUsageTokens(usageSource, 'gemini');
          if ([normalized.promptTokens, normalized.completionTokens, normalized.cachedTokens].every(value => value <= 10000000)) {
            usage = normalized;
          }
        } catch (error) {
          if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
        }
      }
    } else {
      const input = usageSource.prompt_tokens ?? usageSource.input_tokens;
      const output = usageSource.completion_tokens ?? usageSource.output_tokens;
      if ([input, output].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 10000000)) {
        const raw = format === 'responses'
          ? { ...usageSource, cached_tokens: usageSource.input_tokens_details?.cached_tokens ?? usageSource.cached_tokens }
          : usageSource;
        const normalized = normalizeUsageTokens(raw, format);
        if ([normalized.promptTokens, normalized.completionTokens, normalized.cachedTokens].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 10000000)) {
          usage = normalized;
        }
      }
    }
  }
  let error = null;
  if (format === 'anthropic') {
    if (data.stop_reason === 'max_tokens') error = '上游回答因输出 Token 上限截断';
    if (data.stop_reason === 'refusal' || (data.content || []).some(item => item.type === 'refusal')) error = '上游拒绝回答';
  } else if (format === 'responses') {
    if (data.status === 'incomplete' || data.incomplete_details || (data.output || []).some(item => item.status === 'incomplete')) error = '上游回答未完整生成';
    if ((data.output || []).some(item => item.type === 'refusal' || (item.content || []).some(part => part.type === 'refusal' || part.refusal))) error = '上游拒绝回答';
    if (data.status === 'failed' || data.error) error = '上游生成失败';
  } else if (format === 'gemini') {
    const reason = data.candidates?.[0]?.finishReason;
    if (reason === 'MAX_TOKENS') error = '上游回答因输出 Token 上限截断';
    if (['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'RECITATION', 'LANGUAGE'].includes(reason)) error = '上游回答被安全策略拦截';
    if (['MALFORMED_FUNCTION_CALL', 'MALFORMED_RESPONSE'].includes(reason)) error = '上游生成失败';
  } else {
    const choice = data.choices?.[0];
    if (choice?.finish_reason === 'length') error = '上游回答因输出 Token 上限截断';
    if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) error = '上游拒绝回答或内容被过滤';
  }
  const responseModelValue = format === 'gemini' ? data.modelVersion : data.model;
  return { text: typeof text === 'string' ? text : '', usage, error, response_model: responseModel(data.model, secrets) || responseModel(responseModelValue, secrets) };
}

async function transport({ target, model, key, prompt, signal, beforeSend }) {
  const proxyPool = require('../proxy-pool');
  const spec = requestSpec(target, prompt, key, { provider: model && typeof model === 'object' ? model : null });
  const userAgent = String(model.test_user_agent || '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 500);
  if (userAgent) spec.headers['User-Agent'] = userAgent;
  const url = /^https?:\/\//i.test(spec.path) ? spec.path : upstreamUrl(model.base_url, spec.path, spec.version || '/v1');
  const checked = await validateUrl(url, { allowPrivate: false });
  if (!checked.ok) throw markedError('供应商 URL 未通过安全校验', false);
  const proxy = await proxyPool.getProxyAgent(model);
  if (!await beforeSend()) throw markedError('检测已取消', false);
  const response = await proxyPool.proxyFetch(checked.url.toString(), {
    method: 'POST', headers: spec.headers, body: JSON.stringify(spec.body), signal, agent: proxy?.agent,
    requestContext: { requestId: require('crypto').randomUUID(), purpose: 'model_trace', upstreamAttempts: 0, signal }
  });
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) throw markedError('上游响应超过体积限制', false);
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  let data;
  try { data = JSON.parse(raw); }
  catch (_) {
    if (!response.ok) return { text: '', usage: null, error: `上游 HTTP ${response.status}`, response_model: null,
      definite_rejection: REJECT_STATUSES.includes(response.status), retryable: retryableStatus(response.status) };
    throw markedError('上游响应不是有效 JSON', true);
  }
  const parsed = parseResponse(data, target.protocol, [key]);
  if (!response.ok) {
    parsed.text = '';
    parsed.error = `上游 HTTP ${response.status}`;
    parsed.definite_rejection = !parsed.usage && REJECT_STATUSES.includes(response.status);
    parsed.retryable = !parsed.usage && retryableStatus(response.status);
  }
  if (parsed.usage && (parsed.usage.promptTokens > 4096 || parsed.usage.completionTokens > target.max_output_tokens)) {
    parsed.usage = null;
    parsed.error = '上游报告用量超过确认预算，用量无法可靠结算';
  }
  return parsed;
}

module.exports = { transport, requestSpec, parseResponse };
